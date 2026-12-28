/**
 * [INPUT]: Preferences supplies the committed appearance and change callback. Standalone callers use the original browser preference.
 * [OUTPUT]: AppearanceSettings binds native radio inputs to the shared root theme.
 * [POS]: SettingsPage keeps this control mounted so the theme also applies in Chat.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useId, useLayoutEffect, useState } from "react";
import "./appearance.css";

const storageKey = "qevu.appearance.v1";
const choices = ["system", "light", "dark"] as const;
export type Appearance = (typeof choices)[number];

function restoreAppearance(): Appearance {
	try {
		const value = window.localStorage.getItem(storageKey);
		return value === "dark" || value === "light" ? value : "system";
	} catch {
		return "system";
	}
}

type AppearanceProps = {
	value: Appearance;
	onChange: (value: Appearance) => void;
	disabled?: boolean;
};

function AppearancePicker({ value, onChange, disabled }: AppearanceProps) {
	const group = useId();

	useLayoutEffect(() => {
		const root = document.documentElement;
		if (value === "system") {
			delete root.dataset.theme;
		} else {
			root.dataset.theme = value;
		}
	}, [value]);

	return (
		<fieldset className="appearance-settings" disabled={disabled}>
			<legend className="sr-only">Appearance</legend>
			{choices.map((choice) => (
				<label key={choice}>
					<input
						type="radio"
						name={group}
						value={choice}
						checked={value === choice}
						onChange={() => onChange(choice)}
					/>
					<span
						className="appearance-preview"
						data-mode={choice}
						aria-hidden="true"
					/>
					{choice[0].toUpperCase() + choice.slice(1)}
				</label>
			))}
		</fieldset>
	);
}

function StandaloneAppearance() {
	const [appearance, setAppearance] = useState(restoreAppearance);
	const [failed, setFailed] = useState(false);

	function select(value: Appearance) {
		setAppearance(value);
		try {
			window.localStorage.setItem(storageKey, value);
			setFailed(false);
		} catch {
			setFailed(true);
		}
	}

	return (
		<>
			<AppearancePicker value={appearance} onChange={select} />
			{failed && (
				<p role="alert">
					Couldn’t save this appearance. It applies until you quit.
				</p>
			)}
		</>
	);
}

export function AppearanceSettings(
	props: AppearanceProps | { value?: undefined },
) {
	return props.value === undefined ? (
		<StandaloneAppearance />
	) : (
		<AppearancePicker {...props} />
	);
}
