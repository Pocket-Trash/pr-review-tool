import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { githubJson } from "./intake.mjs";
import { projectInstructionNames } from "./opencode.mjs";

const API = "https://api.github.com";

const octal = (field) =>
  Number.parseInt(
    field.toString("latin1").replace(/\0.*$/s, "").trim() || "0",
    8,
  );

// Pax records are "<length> <key>=<value>\n", read by length so values may hold newlines.
function paxPath(body) {
  let path;
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(0x20, at);
    const length = Number(body.subarray(at, space).toString("latin1"));
    if (space < 0 || !Number.isInteger(length) || length <= space - at + 1)
      throw new Error("malformed pax header in repository archive");
    const record = body.subarray(space + 1, at + length - 1).toString("utf8");
    if (record.startsWith("path=")) path = record.slice(5);
    at += length;
  }
  return path;
}

// Writes the repository at the PR head into destination: regular files only,
// with every agent instruction file left out, so nothing in the PR can steer
// the reviewer or reach outside the folder.
export async function downloadRepository(
  identity,
  token,
  destination,
  fetch = globalThis.fetch,
  { maxTotalBytes = 256 * 1024 * 1024, maxFileBytes = 1024 * 1024 } = {},
) {
  const response = await fetch(
    `${API}/repos/${identity.repository}/tarball/${identity.headSha}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    },
  );
  if (!response.ok)
    throw new Error(`GitHub archive request failed: ${response.status}`);
  let tar;
  try {
    tar = gunzipSync(Buffer.from(await response.arrayBuffer()), {
      maxOutputLength: maxTotalBytes,
    });
  } catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError)
      return {
        omissions: [
          `the repository archive is larger than ${maxTotalBytes} bytes, so repo/ was not provided`,
        ],
      };
    throw error;
  }
  const omissions = [];
  let longPath;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    if (header[124] & 0x80)
      throw new Error("repository archive entry is too large");
    const size = octal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] || 48);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longPath = paxPath(body) ?? longPath;
      continue;
    }
    if (type === "L") {
      longPath = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    const prefix = header
      .subarray(345, 500)
      .toString("utf8")
      .replace(/\0.*$/s, "");
    const shortName = header
      .subarray(0, 100)
      .toString("utf8")
      .replace(/\0.*$/s, "");
    const name = longPath ?? (prefix ? `${prefix}/${shortName}` : shortName);
    longPath = undefined;
    // Directories are created as needed; links, devices and the rest are skipped.
    if (type !== "0" && type !== "7") continue;
    const [top, ...parts] = name.split("/");
    if (
      !top ||
      !parts.length ||
      parts.some((part) => ["", ".", ".."].includes(part))
    )
      throw new Error(`unsafe path in repository archive: ${name}`);
    if (parts.some((part) => projectInstructionNames.has(part.toLowerCase())))
      continue;
    // Search tools obey these, so a PR could hide files from Grep and Glob.
    if ([".ignore", ".rgignore"].includes(parts.at(-1).toLowerCase())) continue;
    const path = parts.join("/");
    if (size > maxFileBytes) {
      omissions.push(`${path}: over ${maxFileBytes} bytes, not copied`);
      continue;
    }
    await mkdir(dirname(join(destination, path)), { recursive: true });
    await writeFile(join(destination, path), body);
  }
  return { omissions };
}

// Reads the repository's rule files at the base commit, which is main.
export async function loadTrustedRules(
  identity,
  paths,
  token,
  fetch = globalThis.fetch,
  maxBytes = 64 * 1024,
) {
  const sections = [];
  for (const path of paths) {
    const file = await githubJson(
      `/repos/${identity.repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${identity.baseSha}`,
      token,
      fetch,
    ).catch((error) => {
      throw new Error(
        `trusted rule ${path} could not be read: ${error.message}`,
      );
    });
    if (file.type !== "file" || file.encoding !== "base64")
      throw new TypeError(`trusted rule ${path} must be a file`);
    sections.push(
      `### ${path}\n\n${Buffer.from(file.content, "base64").toString("utf8").trim()}`,
    );
  }
  const rules = sections.join("\n\n");
  if (Buffer.byteLength(rules) > maxBytes)
    throw new Error(`trusted rules are larger than ${maxBytes} bytes`);
  return rules;
}
