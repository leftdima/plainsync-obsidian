export const MAX_PATH_BYTES = 1024;
export const MAX_SEGMENT_BYTES = 255;
export const MAX_SEGMENT_UTF16 = 255;

const WINDOWS_FORBIDDEN_RE = /[<>:"/\\|?*]/;
const WINDOWS_RESERVED_NAMES = new Set([
	"CON", "PRN", "AUX", "NUL",
	"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
	"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

const BUILTIN_IGNORED_SEGMENTS_CI = new Set([
	".git",
	".trash",
	".sync-trash",
	".ds_store",
	"thumbs.db",
	"desktop.ini",
	".nomedia",
	".spotlight-v100",
	".trashes",
	".fseventsd",
	".stfolder",
	".stversions",
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CONFLICT_SUFFIX_RE = /(?: \(conflict-\d{4}-\d{2}-\d{2}-\d{6}-[a-zA-Z0-9_-]+(?:-\d+)?\))+$/;
const UTF8_ENCODER = new TextEncoder();

export function toNfc(path: string): string {
	return path.normalize("NFC");
}

export function normalizeRelPath(raw: string): string {
	return toNfc(raw).replace(/^\/+|\/+$/g, "");
}

export function isHiddenPath(nfcPath: string): boolean {
	return nfcPath.split("/").some((seg) => seg.startsWith("."));
}

export function parentDir(nfcPath: string): string | null {
	const idx = nfcPath.lastIndexOf("/");
	return idx <= 0 ? null : nfcPath.slice(0, idx);
}

export function ancestorDirs(nfcPath: string): string[] {
	const dirs: string[] = [];
	for (let i = 0; i < nfcPath.length; i++) {
		if (nfcPath[i] === "/") {
			dirs.push(nfcPath.slice(0, i));
		}
	}
	return dirs;
}

export function isValidSha256Hex(value: string): boolean {
	return SHA256_HEX_RE.test(value);
}

export function validateSyncPath(raw: string): string | null {
	if (!raw) {
		return "Path must not be empty";
	}
	if (raw.includes("\\")) {
		return "Backslashes are not allowed in path";
	}
	if (raw.startsWith("/") || raw.endsWith("/")) {
		return "Path must be relative and must not start or end with '/'";
	}

	const nfc = toNfc(raw);
	if (UTF8_ENCODER.encode(nfc).length > MAX_PATH_BYTES) {
		return `Path exceeds maximum length of ${MAX_PATH_BYTES} bytes`;
	}

	for (const seg of nfc.split("/")) {
		const err = validateSegment(seg);
		if (err) {
			return err;
		}
	}
	return null;
}

function validateSegment(seg: string): string | null {
	if (!seg) {
		return "Empty path segment";
	}
	if (seg === "." || seg === "..") {
		return "Path traversal segments '.' and '..' are forbidden";
	}
	if (UTF8_ENCODER.encode(seg).length > MAX_SEGMENT_BYTES) {
		return `Path segment exceeds ${MAX_SEGMENT_BYTES} UTF-8 bytes`;
	}
	if (seg.length > MAX_SEGMENT_UTF16) {
		return `Path segment exceeds ${MAX_SEGMENT_UTF16} UTF-16 code units`;
	}
	if (seg.endsWith(" ") || seg.endsWith(".")) {
		return "Path segment must not end with a space or dot";
	}
	for (let i = 0; i < seg.length; i++) {
		const code = seg.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			return "Control characters are not allowed in path";
		}
	}
	if (WINDOWS_FORBIDDEN_RE.test(seg)) {
		return `Path segment contains forbidden characters: ${seg}`;
	}
	const dotIdx = seg.indexOf(".");
	const stem = (dotIdx === -1 ? seg : seg.slice(0, dotIdx)).replace(/ +$/, "").toUpperCase();
	if (WINDOWS_RESERVED_NAMES.has(stem)) {
		return `Windows reserved name is not allowed: ${seg}`;
	}
	return null;
}

type CustomRule =
	| { kind: "segment"; pattern: string }
	| { kind: "path"; pattern: string; dirOnly: boolean };

export class IgnoreMatcher {
	private readonly configDirLower: string;
	private readonly custom: CustomRule[] = [];

	constructor(configDir: string, customPatterns: readonly string[] = []) {
		this.configDirLower = normalizeRelPath(configDir).toLowerCase();

		for (const raw of customPatterns) {
			const trimmed = raw.trim();
			if (!trimmed || trimmed.startsWith("#") || trimmed.includes("\\")) {
				continue;
			}
			const normalized = toNfc(trimmed);
			const dirOnly = normalized.endsWith("/");
			const body = normalized.replace(/^\/+|\/+$/g, "").toLowerCase();
			if (!body) {
				continue;
			}
			if (body.includes("/")) {
				this.custom.push({ kind: "path", pattern: body, dirOnly });
			} else {
				this.custom.push({ kind: "segment", pattern: body });
			}
		}
	}

	isIgnored(path: string): boolean {
		return this.matches(normalizeRelPath(path), false);
	}

	isDirIgnored(dirPath: string): boolean {
		return this.matches(normalizeRelPath(dirPath), true);
	}

	private matches(normalizedPath: string, dirOnlyCheck: boolean): boolean {
		if (!normalizedPath) {
			return false;
		}
		const lower = normalizedPath.toLowerCase();
		if (
			this.configDirLower &&
			(lower === this.configDirLower || lower.startsWith(`${this.configDirLower}/`))
		) {
			return true;
		}

		const segments = lower.split("/");
		for (const seg of segments) {
			if (BUILTIN_IGNORED_SEGMENTS_CI.has(seg)) {
				return true;
			}
			if (
				seg.endsWith(".icloud") ||
				seg.endsWith(".swp") ||
				seg.endsWith(".tmp") ||
				seg.endsWith(".crdownload") ||
				seg.endsWith(".part") ||
				seg.endsWith("~") ||
				seg.startsWith(".#") ||
				seg.startsWith("._") ||
				seg.startsWith("~$")
			) {
				return true;
			}
		}

		for (const rule of this.custom) {
			if (rule.kind === "segment") {
				if (segments.some((seg) => globMatch(rule.pattern, seg, false))) {
					return true;
				}
			} else {
				if (!dirOnlyCheck && globMatch(rule.pattern, lower, true)) {
					return true;
				}
				if (rule.dirOnly) {
					let prefix = "";
					for (let i = 0; i < segments.length; i++) {
						prefix = i === 0 ? segments[i] : `${prefix}/${segments[i]}`;
						if (globMatch(rule.pattern, prefix, true)) {
							return true;
						}
					}
				}
			}
		}

		return false;
	}
}

type GlobToken =
	| { kind: "doubleStarSlash" }
	| { kind: "doubleStar" }
	| { kind: "star" }
	| { kind: "question" }
	| { kind: "literal"; ch: string };

function parseGlobTokens(pattern: string, slashAware: boolean): GlobToken[] {
	const chars = Array.from(pattern);
	const tokens: GlobToken[] = [];
	let i = 0;

	while (i < chars.length) {
		if (chars[i] === "*") {
			const start = i;
			while (i < chars.length && chars[i] === "*") {
				i++;
			}
			if (slashAware && i - start >= 2) {
				if (i < chars.length && chars[i] === "/") {
					i++;
					tokens.push({ kind: "doubleStarSlash" });
				} else {
					tokens.push({ kind: "doubleStar" });
				}
			} else {
				tokens.push({ kind: "star" });
			}
		} else if (chars[i] === "?") {
			i++;
			tokens.push({ kind: "question" });
		} else {
			tokens.push({ kind: "literal", ch: chars[i] });
			i++;
		}
	}

	return tokens;
}

export function globMatch(pattern: string, text: string, slashAware: boolean): boolean {
	const tokens = parseGlobTokens(pattern, slashAware);
	const chars = Array.from(text);
	const n = chars.length;

	let prev = new Array<boolean>(n + 1).fill(false);
	prev[0] = true;
	let curr = new Array<boolean>(n + 1).fill(false);

	for (const tok of tokens) {
		curr.fill(false);
		switch (tok.kind) {
			case "literal":
				for (let j = 0; j < n; j++) {
					if (prev[j] && chars[j] === tok.ch) {
						curr[j + 1] = true;
					}
				}
				break;
			case "question":
				for (let j = 0; j < n; j++) {
					if (prev[j] && (!slashAware || chars[j] !== "/")) {
						curr[j + 1] = true;
					}
				}
				break;
			case "star":
				for (let j = 0; j <= n; j++) {
					if (prev[j]) {
						curr[j] = true;
					}
					if (curr[j] && j < n && (!slashAware || chars[j] !== "/")) {
						curr[j + 1] = true;
					}
				}
				break;
			case "doubleStar": {
				let seen = false;
				for (let j = 0; j <= n; j++) {
					if (prev[j]) {
						seen = true;
					}
					if (seen) {
						curr[j] = true;
					}
				}
				break;
			}
			case "doubleStarSlash": {
				let seen = false;
				for (let j = 0; j <= n; j++) {
					if (prev[j]) {
						seen = true;
						if (j === 0 || chars[j - 1] === "/") {
							curr[j] = true;
						}
					}
					if (seen && j < n && chars[j] === "/") {
						curr[j + 1] = true;
					}
				}
				break;
			}
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}

	return prev[n];
}

function pad2(n: number): string {
	return n < 10 ? `0${n}` : `${n}`;
}

function formatConflictTimestamp(date: Date): string {
	const yyyy = date.getFullYear();
	const mm = pad2(date.getMonth() + 1);
	const dd = pad2(date.getDate());
	const hh = pad2(date.getHours());
	const min = pad2(date.getMinutes());
	const ss = pad2(date.getSeconds());
	return `${yyyy}-${mm}-${dd}-${hh}${min}${ss}`;
}

export function sanitizeDeviceName(deviceName: string): string {
	const cleaned = toNfc(deviceName)
		.replace(/[^a-zA-Z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return cleaned || "device";
}

export function isConflictCopyPath(rawPath: string): boolean {
	const nfc = normalizeRelPath(rawPath);
	if (!nfc) {
		return false;
	}
	const slashIdx = nfc.lastIndexOf("/");
	const fileName = slashIdx >= 0 ? nfc.slice(slashIdx + 1) : nfc;
	const dotIdx = fileName.lastIndexOf(".");
	const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
	return CONFLICT_SUFFIX_RE.test(stem);
}

/**
 * Generates `Name (conflict-YYYY-MM-DD-HHmmss-<device>).ext`, stripping any prior conflict tag
 * to avoid recursive chains and adding `-2`, `-3`, ... if a case-insensitive collision exists.
 */
export function buildConflictPath(
	rawPath: string,
	deviceName: string,
	now: Date,
	existingPathsLower: ReadonlySet<string>,
): string {
	const nfc = normalizeRelPath(rawPath);
	const slashIdx = nfc.lastIndexOf("/");
	const dir = slashIdx >= 0 ? nfc.slice(0, slashIdx) : "";
	const fileName = slashIdx >= 0 ? nfc.slice(slashIdx + 1) : nfc;

	const dotIdx = fileName.lastIndexOf(".");
	const hasExt = dotIdx > 0;
	const rawStem = hasExt ? fileName.slice(0, dotIdx) : fileName;
	const ext = hasExt ? fileName.slice(dotIdx) : "";

	const strippedStem = rawStem.replace(CONFLICT_SUFFIX_RE, "");
	const baseStem = strippedStem || rawStem;

	const ts = formatConflictTimestamp(now);
	const safeDevice = sanitizeDeviceName(deviceName);

	for (let counter = 1; counter < 10_000; counter++) {
		const tag = counter === 1
			? `conflict-${ts}-${safeDevice}`
			: `conflict-${ts}-${safeDevice}-${counter}`;
		const candidateName = `${baseStem} (${tag})${ext}`;
		const candidate = dir ? `${dir}/${candidateName}` : candidateName;
		if (!existingPathsLower.has(candidate.toLowerCase())) {
			return candidate;
		}
	}

	const fallbackName = `${baseStem} (conflict-${ts}-${safeDevice}-${Date.now()})${ext}`;
	return dir ? `${dir}/${fallbackName}` : fallbackName;
}
