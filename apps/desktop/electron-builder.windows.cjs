function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing Windows signing configuration: ${name}`);
  return value;
}

module.exports = {
  extends: "./electron-builder.yml",
  forceCodeSigning: true,
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    azureSignOptions: {
      endpoint: required("AZURE_SIGNING_ENDPOINT"),
      codeSigningAccountName: required("AZURE_SIGNING_ACCOUNT"),
      certificateProfileName: required("AZURE_SIGNING_PROFILE"),
      publisherName: required("AZURE_SIGNING_PUBLISHER"),
    },
  },
};
