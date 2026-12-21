// Parallel verification worker: receives a cloned program + fn indices,
// re-checks those functions (infer + verify), returns their obligations.
import { Checker, collectCheckableFns } from "./checker.ts";

declare const self: any;

self.onmessage = (e: any) => {
  const { program, indices } = e.data;
  const checker = new Checker(program);
  const fns = collectCheckableFns(program);
  const out: any[] = [];
  for (const i of indices) {
    const before = checker.obligations.length;
    checker.checkFn(fns[i].node, fns[i].owner);
    out.push({ index: i, obligations: checker.obligations.slice(before) });
  }
  self.postMessage(out);
};
