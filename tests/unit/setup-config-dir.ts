import fs from "fs";
import os from "os";
import path from "path";

// endpoint approvals are kept in a per-user folder (see eventraConfigDir): point it at a throwaway
// folder so no test ever writes to the real ~/.config/eventra
process.env.EVENTRA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-config-dir-"));

// The unit tests load fixture plugins (`@eventra_dev/cli-plugin-fixture-valid`, `-localtest`, ...), which are
// not among the four packages the CLI trusts. This is the one place that allows them, for every test file; the
// tests of the allowlist itself switch it off (see loadPlugins.test.ts).
import { testOnlyTrustedPluginPattern } from "../../src/plugin/loadPlugins";

testOnlyTrustedPluginPattern.current = /^@eventra_dev\/cli-plugin-[a-z0-9]+(?:-[a-z0-9]+)*$/;
