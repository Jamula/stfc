import { app } from "@azure/functions";

app.http("noMention", {
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async () => {
    return { status: 200, body: "no auth symbol" };
  },
});
