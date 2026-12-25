import { parentPort } from "node:worker_threads";
import { ONE } from "@astra/shared";
import { newId } from "../ids.js";
parentPort?.postMessage({ one: ONE, id: newId().length });
