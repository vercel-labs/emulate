/**
 * The browser entry: the same GitHub REST emulator without the git transport, which needs a process and a
 * filesystem. A bundler that targets the browser picks this entry, so the worker bundle holds no Node-only imports.
 */

import { createGitHubPlugin } from "./plugin.js";

export * from "./plugin.js";
export { createGitHubPlugin };

export const githubPlugin = createGitHubPlugin();

export default githubPlugin;
