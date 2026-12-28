import type { BackingStoreFactory } from "@du-et-yourself/core/ports";
import { known, text } from "@du-et-yourself/core/settings";
import { GoogleClient } from "./google.ts";
import { sheets } from "./plugin.ts";

const factory: BackingStoreFactory = {
  name: "sheets",
  create(settings, { env, timeZone }) {
    known(settings, ["titlePrefix"], "store");
    return sheets({
      google: new GoogleClient({
        clientId: env("GOOGLE_CLIENT_ID"),
        clientSecret: env("GOOGLE_CLIENT_SECRET"),
        refreshToken: env("GOOGLE_REFRESH_TOKEN"),
      }),
      titlePrefix: text(settings.titlePrefix, "store.titlePrefix"),
      signingKey: env("RECORD_SIGNING_KEY"),
      timeZone,
    });
  },
};

export default factory;
