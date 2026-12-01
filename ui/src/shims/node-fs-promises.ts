// Browser stand-in for node:fs/promises. Only src/core/loader.ts's readInfraDir/loadInfraDir use
// these, and the UI never calls them: it hands loadInfraFiles the files it already has.
function unavailable(): never {
  throw new Error("not available in the browser");
}

export const lstat = unavailable;
export const readdir = unavailable;
export const readFile = unavailable;
