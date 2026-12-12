import "varlock/auto-load";
import { ENV } from "varlock/env";

export const settings = ENV;
export const loadEnv = () => settings;
