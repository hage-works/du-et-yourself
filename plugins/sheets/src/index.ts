import type { BackingStoreFactory } from "@du-et-yourself/core/ports";
import { ConfigError, known, text } from "@du-et-yourself/core/settings";
import { GoogleClient, parseServiceAccount } from "./google.ts";
import { sheets } from "./plugin.ts";

const factory: BackingStoreFactory = {
  name: "sheets",
  create(settings, { env }) {
    known(settings, ["spreadsheetId"], "store");
    const spreadsheetId = text(settings.spreadsheetId, "store.spreadsheetId");
    if (!/^[\w-]+$/.test(spreadsheetId)) {
      throw new ConfigError("store.spreadsheetId には、URL の /d/ と /edit の間の ID だけを書いてください");
    }
    return sheets({
      google: new GoogleClient(parseServiceAccount(env("GOOGLE_SERVICE_ACCOUNT_KEY"))),
      spreadsheetId,
      signingKey: env("RECORD_SIGNING_KEY"),
    });
  },
};

export default factory;
