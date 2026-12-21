import { app } from "@azure/functions";
import { requireAllowedUser } from "./_lib/auth.js";

app.http("emptyHandler", {
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async () => {
  },
});

void requireAllowedUser;
