export type EnvCapacityTier = 'OK' | 'WARN' | 'CRITICAL';

export interface EnvironmentReport {
  platform: NodeJS.Platform;
  cpuThreads: number;
  freeDiskGB: number;
  totalMemGB: number;
  availMemGB: number;
  freeVramGB: number | null;
  gpuName: string | null;
  tier: EnvCapacityTier;
  advice: string;
}

export const DEFAULT_WALK_IGNORE: ReadonlySet<string>;

export function parseCliArg(flag: string, argv?: ReadonlyArray<string>): string | undefined;
export function parsePositiveInt(raw: string | undefined): number | undefined;

export function probeAvailableMemoryGB(): number;
export function probeFreeDiskGB(projectRoot?: string): number;
export function probeNvidiaVram(): {
  freeVramGB: number | null;
  gpuName: string | null;
};
export function probeSystemEnvironment(projectRoot?: string): EnvironmentReport;

export function findBundledFfmpegDirs(projectRoot?: string): string[];

export function resolveFfmpegBinary(
  projectRoot?: string,
  options?: {verifyGlobal?: false}
): string;
export function resolveFfmpegBinary(
  projectRoot: string | undefined,
  options: {verifyGlobal: true}
): string | null;

export function walkFilesSorted(
  dir: string,
  extraIgnore?: ReadonlySet<string>
): string[];

export function fileSha256(file: string): string;
export function tryLock(file: string): (() => void) | null;
export function enterProject(root: string, exclusive?: boolean): () => void;
export function isProcessAlive(pid: number): boolean;
export function checkLedgerLock(projectRoot?: string): void;
