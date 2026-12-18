import { PackageManager } from "../helpers/get-pkg-manager";

export type TemplateType =
  | "app"
  | "app-api"
  | "app-empty"
  | "app-tw"
  | "app-tw-empty"
  | "default"
  | "default-empty"
  | "default-tw"
  | "default-tw-empty";
export type TemplateMode = "js" | "ts";

export interface GetTemplateFileArgs {
  template: TemplateType;
  mode: TemplateMode;
  file: string;
}

export interface InstallTemplateArgs {
  appName: string;
  root: string;
  packageManager: PackageManager;
  isOnline: boolean;
  template: TemplateType;
  mode: TemplateMode;
  eslint: boolean;
  biome: boolean;
  tailwind: boolean;
  srcDir: boolean;
  importAlias: string;
  skipInstall: boolean;
  bundler: Bundler;
  reactCompiler: boolean;
  cacheComponents: boolean;
  agentFeedback: boolean;
}

export interface GetTemplateEntriesArgs {
  template: TemplateType;
  mode: TemplateMode;
  eslint: boolean;
  biome: boolean;
  tailwind: boolean;
  bundler: Bundler;
  srcDir: boolean;
  agentsMd: boolean;
}

export enum Bundler {
  Turbopack = "turbopack",
  Rspack = "rspack",
}
