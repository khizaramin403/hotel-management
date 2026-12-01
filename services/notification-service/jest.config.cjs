/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  testMatch: ["**/*.test.ts"],
  clearMocks: true,
  transformIgnorePatterns: [
    "node_modules/(?!.*(?:web-push|https-proxy-agent|agent-base|proxy-agent-negotiate))",
  ],
  transform: {
    "^.+\\.[tj]sx?$": [
      "ts-jest",
      {
        tsconfig: {
          rootDir: ".",
          module: "CommonJS",
          moduleResolution: "Node",
          ignoreDeprecations: "6.0",
          types: ["node", "jest"],
          allowJs: true,
          esModuleInterop: true,
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
        },
      },
    ],
  },
};
