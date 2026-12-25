import fs from "node:fs";
import path from "node:path";
import { buildZip } from "../../src/downloader/zip.js";

/** Write a small CBZ, creating its folder. It holds one page unless `pages` says otherwise. */
export function writeCbz(
  file: string,
  options: {
    comicInfo?: string;
    pages?: { name: string; data: Buffer }[];
  } = {}
): string {
  const pages = options.pages ?? [
    { name: "001.jpg", data: Buffer.from("page") },
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    buildZip([
      ...(options.comicInfo === undefined
        ? []
        : [{ name: "ComicInfo.xml", data: Buffer.from(options.comicInfo) }]),
      ...pages,
    ])
  );
  return file;
}
