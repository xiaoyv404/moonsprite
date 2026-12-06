/** All starts are relative to the encode Worker's performance.timeOrigin. */
export interface ProjectSaveWorkerTiming {
  resourcesStartMs: number
  resourcesMs: number
  zipStartMs: number
  zipMs: number
  rehydrateStartMs?: number
  rehydrateMs?: number
  workerTimeOriginMs?: number
}
