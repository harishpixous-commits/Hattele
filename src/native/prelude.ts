// The runtime of native programs as one text: the Rust files of this folder, in one crate.
import core from "./core.rs" with { type: "text" };
import values from "./values.rs" with { type: "text" };
import methods from "./methods.rs" with { type: "text" };
import math from "./math.rs" with { type: "text" };
import json from "./json.rs" with { type: "text" };
import text from "./text.rs" with { type: "text" };
import memory from "./memory.rs" with { type: "text" };
import system from "./system.rs" with { type: "text" };
import crypto from "./crypto.rs" with { type: "text" };
import threads from "./threads.rs" with { type: "text" };
import net from "./net.rs" with { type: "text" };
import db from "./db.rs" with { type: "text" };
import server from "./server.rs" with { type: "text" };
import ui from "./ui.rs" with { type: "text" };
import { rustTables } from "../math.ts";

export const RUST_PRELUDE = [core, values, methods, rustTables(), math, json, text, memory, system, crypto, threads, net, db, server, ui].join("\n").replace(/\r\n/g, "\n");
