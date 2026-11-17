// Tests replace Nimbus with a stand-in Durable Object (vitest.config.ts), so the test Worker does not load Nimbus's
// own classes and entrypoints: they add tens of megabytes of modules to every test file.
export {};
