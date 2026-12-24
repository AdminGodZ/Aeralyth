import { defineRailway, github, project, service } from "railway/iac";

// This file manages the app's own service. The database and the bucket of the
// project belong to no file, and an apply leaves them alone.
export const partial = "aeralyth";

export default defineRailway(() => {
  const aeralyth = service("aeralyth", {
    source: github("AdminGodZ/Aeralyth", {
      branch: "master",
      // A commit is deployed once its checks have passed.
      checkSuites: true,
    }),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      buildEnvironment: "V3",
    },
    // A migration that fails keeps the running release in place.
    preDeploy: "/app/scripts/migrate-production.sh",
    start: "/app/scripts/start-production.sh",
    healthcheck: "/health/ready",
    healthcheckTimeout: 300,
    replicas: { "europe-west4-drams3a": 1 },
    domains: ["cloud.admingod.ch"],
    deploy: {
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
      overlapSeconds: 0,
      // As long as the API and the proxy take to finish running requests.
      drainingSeconds: 30,
      sleepApplication: true,
    },
  });

  return project("Aeralyth", {
    // Variables are set in Railway and are not part of this file.
    variables: { managed: false },
    resources: [aeralyth],
  });
});
