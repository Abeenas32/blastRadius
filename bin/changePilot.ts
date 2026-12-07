#!/usr/bin/env node
// Load .env (git-ignored) before anything reads process.env. See .env.example for the variables.
import "dotenv/config";
import { runCli } from "../src/cli/index.js";

await runCli(process.argv);