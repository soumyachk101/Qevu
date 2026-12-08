// [INPUT]: Host microphone stream and Apple Silicon Speech / AVSpeech system frameworks.
// [OUTPUT]: Strict on-device speech recognition, live audio level metering, memory-only cleanup, and local TTS.
// [POS]: Compiled exclusively on macOS targets by build.rs; fails closed whenever on-device recognition is unavailable.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

static NSLock *gVoiceLock = nil;
static AVAudioEngine *gAudioEngine = nil;
static SFSpeechRecognizer *gRecognizer = nil;
static SFSpeechAudioBufferRecognitionRequest *gRequest = nil;
static SFSpeechRecognitionTask *gTask = nil;
static AVSpeechSynthesizer *gSynthesizer = nil;
static NSString *gPartialTranscript = nil;
static NSString *gLastError = nil;
static float gSmoothedLevel = 0.0f;
static BOOL gIsRecording = NO;
static BOOL gFinalReceived = NO;
static dispatch_semaphore_t gFinalSemaphore = nil;

static void qevu_init_lock(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gVoiceLock = [[NSLock alloc] init];
    });
}

static void qevu_copy_utf8(NSString *source, char *dst, size_t cap) {
    if (dst == NULL || cap == 0) {
        return;
    }
    dst[0] = '\0';
    if (source == nil || source.length == 0) {
        return;
    }
    const char *utf8 = [source UTF8String];
    if (utf8 == NULL) {
        return;
    }
    size_t len = strlen(utf8);
    if (len >= cap) {
        len = cap - 1;
        // Avoid slicing inside a UTF-8 continuation sequence.
        while (len > 0 && (((unsigned char)utf8[len]) & 0xC0) == 0x80) {
            len--;
        }
    }
    memcpy(dst, utf8, len);
    dst[len] = '\0';
}

static SFSpeechRecognizer *qevu_create_on_device_recognizer(void) {
    NSLocale *current = [NSLocale currentLocale];
    SFSpeechRecognizer *primary = [[SFSpeechRecognizer alloc] initWithLocale:current];
    if (primary != nil && primary.supportsOnDeviceRecognition && primary.isAvailable) {
        return primary;
    }
    NSArray<NSString *> *fallbacks = @[ @"en-US", @"en-IN", @"en-GB" ];
    for (NSString *ident in fallbacks) {
        NSLocale *loc = [NSLocale localeWithLocaleIdentifier:ident];
        SFSpeechRecognizer *alt = [[SFSpeechRecognizer alloc] initWithLocale:loc];
        if (alt != nil && alt.supportsOnDeviceRecognition && alt.isAvailable) {
            return alt;
        }
    }
    if (primary != nil && primary.supportsOnDeviceRecognition) {
        return primary;
    }
    for (NSString *ident in fallbacks) {
        NSLocale *loc = [NSLocale localeWithLocaleIdentifier:ident];
        SFSpeechRecognizer *alt = [[SFSpeechRecognizer alloc] initWithLocale:loc];
        if (alt != nil && alt.supportsOnDeviceRecognition) {
            return alt;
        }
    }
    return nil;
}

static void qevu_cleanup_locked(BOOL cancelTask) {
    if (gAudioEngine != nil) {
        @try {
            [[gAudioEngine inputNode] removeTapOnBus:0];
        } @catch (NSException *ignored) {
            (void)ignored;
        }
        [gAudioEngine stop];
        gAudioEngine = nil;
    }
    if (gRequest != nil) {
        [gRequest endAudio];
        gRequest = nil;
    }
    if (gTask != nil) {
        if (cancelTask) {
            [gTask cancel];
        }
        gTask = nil;
    }
    gRecognizer = nil;
    gPartialTranscript = nil;
    gLastError = nil;
    gSmoothedLevel = 0.0f;
    gIsRecording = NO;
    gFinalReceived = NO;
    if (gFinalSemaphore != nil) {
        dispatch_semaphore_signal(gFinalSemaphore);
        gFinalSemaphore = nil;
    }
}

bool qevu_macos_on_device_stt_available(void) {
    @autoreleasepool {
        return qevu_create_on_device_recognizer() != nil;
    }
}

bool qevu_macos_local_tts_available(void) {
    @autoreleasepool {
        return [AVSpeechSynthesisVoice speechVoices].count > 0;
    }
}

int32_t qevu_macos_start_dictation(char *err_buf, size_t err_cap) {
    @autoreleasepool {
        qevu_init_lock();

        if ([NSThread isMainThread]) {
            qevu_copy_utf8(@"Voice start must run off the main thread.", err_buf, err_cap);
            return -1;
        }

        // 1. Verify strictly on-device recognizer before requesting permissions.
        SFSpeechRecognizer *rec = qevu_create_on_device_recognizer();
        if (rec == nil || !rec.supportsOnDeviceRecognition) {
            qevu_copy_utf8(
                @"On-device speech recognition is unavailable on this Mac. Enable Dictation in macOS System Settings.",
                err_buf,
                err_cap
            );
            return -1;
        }

        // 2. Request Microphone authorization if needed.
        AVAuthorizationStatus micStatus = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
        if (micStatus == AVAuthorizationStatusNotDetermined) {
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block BOOL granted = NO;
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                                     completionHandler:^(BOOL allowed) {
                granted = allowed;
                dispatch_semaphore_signal(sem);
            }];
            dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 60LL * NSEC_PER_SEC));
            micStatus = granted ? AVAuthorizationStatusAuthorized : AVAuthorizationStatusDenied;
        }
        if (micStatus != AVAuthorizationStatusAuthorized) {
            qevu_copy_utf8(
                @"Microphone access denied. Allow Qevu in macOS System Settings → Privacy & Security → Microphone.",
                err_buf,
                err_cap
            );
            return -1;
        }

        // 3. Request Speech Recognition authorization if needed.
        SFSpeechRecognizerAuthorizationStatus speechStatus = [SFSpeechRecognizer authorizationStatus];
        if (speechStatus == SFSpeechRecognizerAuthorizationStatusNotDetermined) {
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block SFSpeechRecognizerAuthorizationStatus resolved = speechStatus;
            [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
                resolved = status;
                dispatch_semaphore_signal(sem);
            }];
            dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 60LL * NSEC_PER_SEC));
            speechStatus = resolved;
        }
        if (speechStatus != SFSpeechRecognizerAuthorizationStatusAuthorized) {
            qevu_copy_utf8(
                @"Speech Recognition access denied. Allow Qevu in macOS System Settings → Privacy & Security → Speech Recognition.",
                err_buf,
                err_cap
            );
            return -1;
        }

        if (!rec.isAvailable) {
            qevu_copy_utf8(
                @"On-device speech recognizer is warming up or unavailable right now. Try again in a moment.",
                err_buf,
                err_cap
            );
            return -1;
        }

        [gVoiceLock lock];
        if (gIsRecording) {
            [gVoiceLock unlock];
            qevu_copy_utf8(@"Recording is already active.", err_buf, err_cap);
            return -1;
        }
        qevu_cleanup_locked(YES);

        AVAudioEngine *engine = [[AVAudioEngine alloc] init];
        AVAudioInputNode *inputNode = engine.inputNode;
        AVAudioFormat *format = [inputNode outputFormatForBus:0];
        if (format == nil || format.channelCount == 0 || format.sampleRate <= 0.0) {
            [gVoiceLock unlock];
            qevu_copy_utf8(@"No active microphone input device was found.", err_buf, err_cap);
            return -1;
        }

        SFSpeechAudioBufferRecognitionRequest *request = [[SFSpeechAudioBufferRecognitionRequest alloc] init];
        request.requiresOnDeviceRecognition = YES;
        request.shouldReportPartialResults = YES;
        if (@available(macOS 13.0, *)) {
            request.addsPunctuation = YES;
        }

        gPartialTranscript = @"";
        gLastError = nil;
        gSmoothedLevel = 0.0f;
        gFinalReceived = NO;
        gFinalSemaphore = dispatch_semaphore_create(0);

        [inputNode installTapOnBus:0
                        bufferSize:1024
                            format:format
                             block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
            (void)when;
            [request appendAudioPCMBuffer:buffer];
            if (buffer.floatChannelData != NULL && buffer.frameLength > 0) {
                const float *samples = buffer.floatChannelData[0];
                AVAudioFrameCount count = buffer.frameLength;
                double sum = 0.0;
                for (AVAudioFrameCount i = 0; i < count; i++) {
                    double s = (double)samples[i];
                    sum += s * s;
                }
                double rms = sqrt(sum / (double)count);
                float scaled = (float)fmin(1.0, fmax(0.0, rms * 7.5));
                [gVoiceLock lock];
                gSmoothedLevel = (gSmoothedLevel * 0.50f) + (scaled * 0.50f);
                [gVoiceLock unlock];
            }
        }];

        SFSpeechRecognitionTask *task = [rec recognitionTaskWithRequest:request
                                                          resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
            [gVoiceLock lock];
            if (result != nil) {
                NSString *text = result.bestTranscription.formattedString;
                if (text != nil && text.length > 0) {
                    gPartialTranscript = [text copy];
                }
                if (result.isFinal) {
                    gFinalReceived = YES;
                    if (gFinalSemaphore != nil) {
                        dispatch_semaphore_signal(gFinalSemaphore);
                    }
                }
            }
            if (error != nil && !gFinalReceived) {
                // Benign EOF / no-speech codes (1110) or manual cancellation (301/216) should not fail cleanly stopped sessions.
                BOOL benign = (error.code == 1110 || error.code == 301 || error.code == 216);
                if (!benign && error.localizedDescription != nil) {
                    gLastError = [error.localizedDescription copy];
                }
                gFinalReceived = YES;
                if (gFinalSemaphore != nil) {
                    dispatch_semaphore_signal(gFinalSemaphore);
                }
            }
            [gVoiceLock unlock];
        }];

        [engine prepare];
        NSError *startErr = nil;
        if (![engine startAndReturnError:&startErr]) {
            [inputNode removeTapOnBus:0];
            [task cancel];
            gFinalSemaphore = nil;
            [gVoiceLock unlock];
            qevu_copy_utf8(
                startErr.localizedDescription ?: @"Could not start audio input engine.",
                err_buf,
                err_cap
            );
            return -1;
        }

        gAudioEngine = engine;
        gRecognizer = rec;
        gRequest = request;
        gTask = task;
        gIsRecording = YES;
        [gVoiceLock unlock];
        return 0;
    }
}

bool qevu_macos_poll_dictation(
    int32_t *out_level,
    char *text_buf,
    size_t text_cap,
    char *err_buf,
    size_t err_cap
) {
    @autoreleasepool {
        qevu_init_lock();
        [gVoiceLock lock];
        BOOL recording = gIsRecording;
        float lvl = gSmoothedLevel;
        NSString *partial = gPartialTranscript ? [gPartialTranscript copy] : @"";
        NSString *err = gLastError ? [gLastError copy] : nil;
        [gVoiceLock unlock];

        if (out_level != NULL) {
            int32_t pct = (int32_t)llroundf(lvl * 100.0f);
            if (pct < 0) pct = 0;
            if (pct > 100) pct = 100;
            *out_level = pct;
        }
        qevu_copy_utf8(partial, text_buf, text_cap);
        qevu_copy_utf8(err, err_buf, err_cap);
        return recording;
    }
}

int32_t qevu_macos_stop_dictation(
    char *out_buf,
    size_t out_cap,
    char *err_buf,
    size_t err_cap
) {
    @autoreleasepool {
        qevu_init_lock();
        [gVoiceLock lock];
        if (!gIsRecording) {
            [gVoiceLock unlock];
            qevu_copy_utf8(@"No active voice recording.", err_buf, err_cap);
            return -1;
        }
        if (gAudioEngine != nil) {
            @try {
                [[gAudioEngine inputNode] removeTapOnBus:0];
            } @catch (NSException *ignored) {
                (void)ignored;
            }
            [gAudioEngine stop];
            gAudioEngine = nil;
        }
        if (gRequest != nil) {
            [gRequest endAudio];
        }
        dispatch_semaphore_t sem = gFinalSemaphore;
        BOOL alreadyFinal = gFinalReceived;
        gIsRecording = NO;
        gSmoothedLevel = 0.0f;
        [gVoiceLock unlock];

        if (!alreadyFinal && sem != nil) {
            dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 750LL * NSEC_PER_MSEC));
        }

        [gVoiceLock lock];
        NSString *finalText = gPartialTranscript
            ? [gPartialTranscript stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]]
            : @"";
        NSString *err = gLastError ? [gLastError copy] : nil;
        qevu_cleanup_locked(YES);
        [gVoiceLock unlock];

        if (err != nil && finalText.length == 0) {
            qevu_copy_utf8(err, err_buf, err_cap);
            return -1;
        }
        qevu_copy_utf8(finalText, out_buf, out_cap);
        return 0;
    }
}

void qevu_macos_cancel_dictation(void) {
    @autoreleasepool {
        qevu_init_lock();
        [gVoiceLock lock];
        qevu_cleanup_locked(YES);
        [gVoiceLock unlock];
    }
}

int32_t qevu_macos_speak_text(const char *utf8_text, char *err_buf, size_t err_cap) {
    @autoreleasepool {
        qevu_init_lock();
        if (utf8_text == NULL) {
            qevu_copy_utf8(@"Invalid voice text.", err_buf, err_cap);
            return -1;
        }
        NSString *text = [[NSString alloc] initWithUTF8String:utf8_text];
        if (text == nil || text.length == 0) {
            qevu_copy_utf8(@"Invalid voice text.", err_buf, err_cap);
            return -1;
        }
        [gVoiceLock lock];
        if (gSynthesizer == nil) {
            gSynthesizer = [[AVSpeechSynthesizer alloc] init];
        }
        if (gSynthesizer.isSpeaking) {
            [gSynthesizer stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
        }
        AVSpeechUtterance *utterance = [[AVSpeechUtterance alloc] initWithString:text];
        AVSpeechSynthesisVoice *voice = [AVSpeechSynthesisVoice voiceWithLanguage:nil];
        if (voice != nil) {
            utterance.voice = voice;
        }
        [gSynthesizer speakUtterance:utterance];
        [gVoiceLock unlock];
        return 0;
    }
}
