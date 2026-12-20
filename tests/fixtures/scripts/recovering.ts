// Test fixture: logs each phase it is called with to ./calls.log and prints ./control.json[phase] as its stdout.
// Each log line also carries the script's PID namespace link: it differs from the service's when the script is confined.
import { appendFileSync, readFileSync, readlinkSync } from "node:fs";

const input = JSON.parse(await new Response(Bun.stdin.stream()).text());
const pidns = readlinkSync("/proc/self/ns/pid");
appendFileSync("calls.log", `${JSON.stringify({ ...input, pidns })}\n`);
const control = JSON.parse(readFileSync("control.json", "utf8"));
console.log(JSON.stringify(control[input.phase ?? "legacy"]));
