// playwright.measure.config.mjs — runs the measuring specs beside the UI notebooks (`measure-*.spec.mjs`), which the e2e
// suite (tests/e2e/) and CI never run: the repo's own config, its test queue and stale-bundle check included, pointed here.
import base from "../../playwright.config.mjs";

export default { ...base, testDir: ".", testMatch: /measure-.*\.spec\.mjs$/, globalSetup: "../../tests/e2e/global-setup.mjs", workers: 1 };
