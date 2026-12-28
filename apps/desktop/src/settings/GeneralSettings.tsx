/**
 * [INPUT]: The projects adapter lists local projects. App supplies the active project and selection callback.
 * [OUTPUT]: GeneralSettings changes the chat workspace and links to project creation and import.
 * [POS]: Selection stays in App so returning to chat preserves the same source scope.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useId, useState } from "react";
import { listProjects, type Project } from "../lib/ipc/projects";
import { Button, Select, SettingsGroup, SettingsRow } from "../ui/primitives";

export function GeneralSettings({
	selectedProjectId,
	onSelectProject,
	onOpenProjects,
}: {
	selectedProjectId: string | null;
	onSelectProject: (project: Project | null) => void;
	onOpenProjects: () => void;
}) {
	const projectId = useId();
	const [projects, setProjects] = useState<Project[] | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let active = true;
		if (failed) return;
		void listProjects().then(
			(rows) => {
				if (active) setProjects(rows);
			},
			() => {
				if (active) setFailed(true);
			},
		);
		return () => {
			active = false;
		};
	}, [failed]);

	const selected = projects?.find(
		(project) => project.id === selectedProjectId,
	);
	return (
		<SettingsGroup title="Workspace">
			<SettingsRow
				label="Active project"
				htmlFor={
					projects && (projects.length || selectedProjectId)
						? projectId
						: undefined
				}
				description="Use this project’s indexed sources in chat."
			>
				{failed ? (
					<>
						<span role="alert">Couldn’t load projects.</span>
						<Button onClick={() => setFailed(false)}>Try again</Button>
					</>
				) : !projects ? (
					<span role="status">Reading projects…</span>
				) : projects.length || selectedProjectId ? (
					<Select
						id={projectId}
						value={selectedProjectId ?? ""}
						onChange={(event) =>
							onSelectProject(
								projects.find((row) => row.id === event.target.value) ?? null,
							)
						}
					>
						<option value="">No project</option>
						{selectedProjectId && !selected && (
							<option disabled value={selectedProjectId}>
								Project unavailable
							</option>
						)}
						{projects.map((project) => (
							<option key={project.id} value={project.id}>
								{project.name}
							</option>
						))}
					</Select>
				) : (
					<span className="qv-description">No projects yet</span>
				)}
			</SettingsRow>
			<SettingsRow
				label="Projects & sources"
				description={
					selected
						? `${selected.documentCount.toLocaleString()} indexed ${selected.documentCount === 1 ? "document" : "documents"} in ${selected.name}`
						: "Create a project or choose files to index."
				}
			>
				<Button onClick={onOpenProjects}>Open projects</Button>
			</SettingsRow>
		</SettingsGroup>
	);
}
