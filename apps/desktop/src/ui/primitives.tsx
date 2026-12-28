/**
 * [INPUT]: React supplies native form props. Callers own values, labels and actions.
 * [OUTPUT]: Button, IconButton, Switch, Select, SettingsGroup and SettingsRow.
 * [POS]: AppShell and feature views share these controls and the tokens in styles.css.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { type ComponentPropsWithRef, type ReactNode, useId } from "react";

export type ButtonProps = ComponentPropsWithRef<"button"> & {
	variant?: "default" | "primary" | "quiet" | "destructive";
};

export function Button({
	variant = "default",
	type = "button",
	className = "",
	...props
}: ButtonProps) {
	return (
		<button
			{...props}
			type={type}
			className={`qv-button ${className}`}
			data-variant={variant}
		/>
	);
}

export type IconButtonProps = ButtonProps & {
	label: string;
	children: ReactNode;
};

export function IconButton({
	label,
	variant = "quiet",
	className = "",
	title = label,
	...props
}: IconButtonProps) {
	return (
		<Button
			{...props}
			variant={variant}
			className={`qv-icon-button ${className}`}
			aria-label={label}
			title={title}
		/>
	);
}

export type SwitchProps = Omit<
	ComponentPropsWithRef<"input">,
	"type" | "role" | "children" | "aria-checked"
> & { checked: boolean };

export function Switch({ className = "", ...props }: SwitchProps) {
	return (
		<input
			{...props}
			type="checkbox"
			role="switch"
			aria-checked={props.checked}
			className={`qv-switch ${className}`}
		/>
	);
}

export type SelectProps = ComponentPropsWithRef<"select">;

export function Select({ className = "", ...props }: SelectProps) {
	return <select {...props} className={`qv-select ${className}`} />;
}

export type SettingsGroupProps = {
	title: ReactNode;
	description?: ReactNode;
	children: ReactNode;
};

export function SettingsGroup({
	title,
	description,
	children,
}: SettingsGroupProps) {
	const heading = useId();
	return (
		<section className="qv-group" aria-labelledby={heading}>
			<h3 id={heading}>{title}</h3>
			<div className="qv-group-body">{children}</div>
			{description && <div className="qv-description">{description}</div>}
		</section>
	);
}

export type SettingsRowProps = {
	label: ReactNode;
	description?: ReactNode;
	htmlFor?: string;
	children: ReactNode;
};

export function SettingsRow({
	label,
	description,
	htmlFor,
	children,
}: SettingsRowProps) {
	return (
		<div className="qv-row">
			<div className="qv-row-copy">
				{htmlFor ? <label htmlFor={htmlFor}>{label}</label> : label}
				{description && <div className="qv-description">{description}</div>}
			</div>
			<div className="qv-row-controls">{children}</div>
		</div>
	);
}
