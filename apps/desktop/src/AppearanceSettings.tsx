/**
 * [INPUT]: Reads a versioned local preference and accepts keyboard-accessible theme swatch selections.
 * [OUTPUT]: AppearanceSettings applies the selected theme to the document root.
 * [POS]: The desktop shell mounts this control once to restore appearance at startup.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useId, useLayoutEffect, useState } from "react";
import "./appearance.css";

const storageKey = "qevu.appearance.v1";
const choices = ["System", "Light", "Dark"] as const;
type Appearance = Lowercase<(typeof choices)[number]>;

function restoreAppearance(): Appearance {
	try {
		const value = window.localStorage.getItem(storageKey);
		return value === "dark" || value === "light" ? value : "system";
	} catch {
		return "system";
	}
}

export function AppearanceSettings() {
	const [appearance, setAppearance] = useState(restoreAppearance);
	const group = useId();

	useLayoutEffect(() => {
		const root = document.documentElement;
		if (appearance === "system") {
			delete root.dataset.theme;
		} else {
			root.dataset.theme = appearance;
		}
	}, [appearance]);

	function select(value: Appearance) {
		setAppearance(value);
		try {
			window.localStorage.setItem(storageKey, value);
		} catch {
			// The selection still applies for this session when storage is blocked.
		}
	}

	return (
		<fieldset className="appearance-settings">
			<legend>Appearance</legend>
			{choices.map((label) => {
				const value = label.toLowerCase() as Appearance;
				return (
					<label key={value} data-appearance={value}>
						<input
							type="radio"
							name={group}
							value={value}
							checked={appearance === value}
							onChange={() => select(value)}
						/>
						<span className="appearance-sample" aria-hidden="true">
							<i />
							<b />
							<em />
						</span>
						<span className="appearance-caption">{label}</span>
					</label>
				);
			})}
		</fieldset>
	);
}
