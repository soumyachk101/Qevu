/**
 * [INPUT]: Chat supplies the accumulated assistant text and its streaming state.
 * [OUTPUT]: MessageContent renders local Markdown with copy controls and keyboard-scrollable code.
 * [POS]: This renderer maps parser nodes to inert React elements inside the transcript.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { parser as javascript } from "@lezer/javascript";
import { parser as python } from "@lezer/python";
import { parser as rust } from "@lezer/rust";
import { type Extension, fromMarkdown } from "mdast-util-from-markdown";
import {
	createElement,
	Fragment,
	memo,
	type ReactNode,
	useDeferredValue,
	useMemo,
	useState,
} from "react";
import "./message-content.css";

const markdownLimit = 32_768;
const highlightLimit = 8_192;
const markupLimit = 2_048;

const typescript = javascript.configure({ dialect: "ts" });
const parsers = new Map([
	["js", javascript],
	["javascript", javascript],
	["ts", typescript],
	["typescript", typescript],
	["jsx", javascript.configure({ dialect: "jsx" })],
	["tsx", javascript.configure({ dialect: "ts jsx" })],
	["python", python],
	["py", python],
	["rust", rust],
	["rs", rust],
]);

const colors = tagHighlighter([
	{ tag: tags.keyword, class: "code-keyword" },
	{ tag: [tags.string, tags.character], class: "code-string" },
	{ tag: [tags.number, tags.bool, tags.null], class: "code-literal" },
	{ tag: tags.comment, class: "code-comment" },
]);

function highlight(code: string, language: string) {
	const parser = parsers.get(language.toLowerCase());
	if (!parser || code.length > highlightLimit) return code;
	const parts: ReactNode[] = [];
	let offset = 0;
	highlightTree(parser.parse(code), colors, (start, end, className) => {
		parts.push(code.slice(offset, start));
		parts.push(
			<span key={start} className={className}>
				{code.slice(start, end)}
			</span>,
		);
		offset = end;
	});
	parts.push(code.slice(offset));
	return parts;
}

const CodeBlock = memo(function CodeBlock({
	code,
	language,
}: {
	code: string;
	language: string;
}) {
	const content = useMemo(() => highlight(code, language), [code, language]);
	const [feedback, setFeedback] = useState<{ code: string; message: string }>();
	async function copy() {
		try {
			await navigator.clipboard.writeText(code);
			setFeedback({ code, message: "Copied." });
		} catch {
			setFeedback({
				code,
				message: "Copy failed. Select the code to copy it.",
			});
		}
	}
	return (
		<div className="message-code">
			<div className="message-code-tools">
				<span>{language || "Code"}</span>
				<button type="button" onClick={copy}>
					Copy code
				</button>
				<span role="status">{feedback?.code === code && feedback.message}</span>
			</div>
			<section
				className="code-scroll"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: Arrow keys scroll wide code samples.
				tabIndex={0}
				aria-label={language ? `${language} code` : "Code block"}
			>
				<pre>
					<code>{content}</code>
				</pre>
			</section>
		</div>
	);
});

// The first line ending belongs to the opening fence. Subsequent endings
// belong to the copyable code, including the one before a closing fence.
const preserveFenceWhitespace: Extension = {
	exit: {
		codeFenced(token) {
			const value = this.resume();
			const node = this.stack.at(-1);
			if (node?.type === "code")
				node.value = value.replace(/^(?:\r\n|[\r\n])/, "");
			this.data.flowCodeInside = undefined;
			this.exit(token);
		},
	},
};

type MarkdownNode = ReturnType<typeof fromMarkdown>["children"][number];

function renderMarkdown(text: string) {
	const plain = <div className="message-plain">{text}</div>;
	if (text.length > markdownLimit) return plain;
	if ((text.match(/[\n\r>*_[\]`~-]/g)?.length ?? 0) > markupLimit) return plain;

	function render(node: MarkdownNode, depth: number): ReactNode {
		const source = () =>
			node.position?.start.offset !== undefined &&
			node.position?.end.offset !== undefined
				? text.slice(node.position.start.offset, node.position.end.offset)
				: "";
		if (depth >= 32) return source();
		const children = () =>
			"children" in node &&
			node.children.map((child) => (
				<Fragment key={child.position?.start.offset}>
					{render(child, depth + 1)}
				</Fragment>
			));
		switch (node.type) {
			case "paragraph":
				return <p>{children()}</p>;
			case "heading":
				return createElement(`h${node.depth}`, null, children());
			case "list":
				return node.ordered ? (
					<ol start={node.start ?? undefined}>{children()}</ol>
				) : (
					<ul>{children()}</ul>
				);
			case "listItem":
				return <li>{children()}</li>;
			case "blockquote":
				return <blockquote>{children()}</blockquote>;
			case "emphasis":
				return <em>{children()}</em>;
			case "strong":
				return <strong>{children()}</strong>;
			case "break":
				return <br />;
			case "thematicBreak":
				return <hr />;
			case "text":
			case "html":
				return node.value;
			case "inlineCode":
				return <code>{node.value}</code>;
			case "code":
				return <CodeBlock code={node.value} language={node.lang ?? ""} />;
			case "link":
				return (
					<span>
						{children()} ({node.url})
					</span>
				);
			case "image":
				return (
					<span>
						{node.alt || "Image"} ({node.url})
					</span>
				);
			default:
				return source();
		}
	}

	try {
		return fromMarkdown(text, {
			mdastExtensions: [preserveFenceWhitespace],
		}).children.map((node) => (
			<Fragment key={node.position?.start.offset}>{render(node, 0)}</Fragment>
		));
	} catch {
		return plain;
	}
}

export const MessageContent = memo(function MessageContent({
	text,
	streaming,
}: {
	text: string;
	streaming: boolean;
}) {
	const deferred = useDeferredValue(text);
	const visible = streaming ? deferred : text;
	const content = useMemo(() => renderMarkdown(visible), [visible]);
	return <div className="message-content">{content}</div>;
});
