#!/usr/bin/env node

import { createRequire } from "node:module";

import { runCli } from "../cli/run-cli.ts";

const require = createRequire(import.meta.url);
const packageJson = require("../../package.json") as { version: string };

process.exitCode = await runCli(process.argv.slice(2), process, packageJson.version, { signals: process });
