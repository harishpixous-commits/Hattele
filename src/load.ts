// Reads programs: from a text, or from files together with the files that their `mod name;` lines name.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Lexer } from "./lexer.ts";
import { ParseError, parseSource } from "./parser.ts";

/** A program as it was read. `program.files` are its files; `names` says what the places in each of them call it, `texts` what is in it. */
export interface Loaded { source: string; program: any; names: (string | undefined)[]; texts: string[] }

export function loadSource(source: string): Loaded {
  const lexer = new Lexer();
  try { return { source, program: parseSource(lexer.tokenize(source), lexer), names: [undefined], texts: [source] }; }
  catch (e: any) { throw Object.assign(e, { source }); }
}

/**
 * Reads the files and the modules in them. A place in any but the first file carries the file's name.
 * `open`: the text of a file that an editor has changed and not saved.
 */
export function loadProgramFromFiles(paths: string[], open: (file: string) => string | undefined = () => undefined): Loaded {
  const items: any[] = [], imports: any[] = [], crateAttrs: string[] = [], names: Loaded["names"] = [], texts: string[] = [];
  const files = new Set<string>(), queue = paths.map((p) => ({ file: resolve(p), ns: "" }));
  const there = (file: string) => open(file) !== undefined || existsSync(file), whole = () => texts.map((t) => `${t}\n`).join("");
  // the queue grows while it is walked
  for (const { file, ns } of queue) {
    if (files.has(file)) continue;
    if (!there(file)) throw new Error(`file not found: ${file}`);
    const source = open(file) ?? readFileSync(file, "utf8"), name = files.size ? relative(process.cwd(), file).replace(/\\/g, "/") : undefined, lexer = new Lexer();
    files.add(file);
    names.push(name);
    texts.push(source);
    try {
      const program = parseSource(lexer.tokenize(source), lexer, name);
      crateAttrs.push(...(program.crateAttrs ?? []));
      imports.push(...(program.imports ?? []));
      for (const item of program.items) {
        if (item.k === "mod" && !item.inline) {
          const dir = dirname(file), found = [join(dir, `${item.name}.ht`), join(dir, item.name, "mod.ht"), join(dir, item.name, "lib.ht")].find(there);
          if (!found) throw new ParseError(`cannot find module \`${item.name}\` (looked for ${item.name}.ht)`, item.sp);
          queue.push({ file: found, ns: item.name });
          continue;
        }
        if (ns) item._ns = ns;
        items.push(item);
      }
    } catch (e: any) { throw Object.assign(e, { file: name, source: whole() }); }
  }
  return { source: whole(), program: { k: "program", items, imports, crateAttrs, files: [...files] }, names, texts };
}
