module.exports = {
  forbidden: [
    { name: "packages-independent-of-apps", severity: "error", from: { path: "^packages/" }, to: { path: "^apps/" } },
    { name: "web-independent-of-server", severity: "error", from: { path: "^apps/web/" }, to: { path: "^apps/server/" } },
    ...["agent", "protocol"].map((name) => ({
      name: "no-cycles-in-" + name,
      severity: "error",
      from: { path: "^packages/" + name + "/" },
      to: { path: "^packages/" + name + "/", circular: true },
    })),
  ],
  options: {
    tsPreCompilationDeps: true,
    doNotFollow: { path: "node_modules" },
  },
};
