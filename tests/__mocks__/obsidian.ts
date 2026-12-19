// Minimal stand-in for the `obsidian` module, which only exists inside the app.
import { vi } from "vitest";

export const requestUrl = vi.fn();

export class Notice {
	static messages: string[] = [];
	constructor(public message: string) {
		Notice.messages.push(message);
	}
}

export class TAbstractFile {
	path = "";
	name = "";
}
export class TFile extends TAbstractFile {
	basename = "";
	extension = "md";
	stat = { mtime: 0, ctime: 0, size: 0 };
}
export class TFolder extends TAbstractFile {
	isRoot(): boolean {
		return this.path === "/";
	}
}

export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Modal {}

export function debounce<T extends unknown[]>(fn: (...args: T) => unknown) {
	const wrapped = (...args: T) => {
		fn(...args);
	};
	wrapped.cancel = () => wrapped;
	return wrapped;
}

export function getAllTags(): string[] {
	return [];
}
