import { randomUUID } from "node:crypto";
import { linkedRepositoryWorld } from "./delivery-integration.js";
import { scriptedGitLabRemote } from "./gitlab-remote.js";
import { localBranchFetch } from "./branch-fetch.js";

export const host = "gitlab.example.com";
export const projectPath = "group/sub/app";
export const repositoryId = "42";
const credentialVariable = "CAB_TEST_GITLAB_DELIVERY_TOKEN";
export const token = "glpat-synthetic-journey-token";

/** A task whose checkout is linked to a GitLab project that a scripted instance stands in for. */
export async function gitlabWorld(
  t: { after: (cleanup: () => void) => void },
  options: { credential?: boolean } = {},
) {
  const remote = scriptedGitLabRemote({ repositoryId });
  remote.state.project = { id: 42, path_with_namespace: projectPath };
  const prior = process.env[credentialVariable];
  process.env[credentialVariable] = token;
  t.after(() => {
    if (prior === undefined) delete process.env[credentialVariable];
    else process.env[credentialVariable] = prior;
  });
  const world = await linkedRepositoryWorld({
    host,
    repositoryId,
    projectPath,
    origin: `https://${host}/${projectPath}.git`,
    delivery: {
      fetcher: remote.fetcher,
      // The scripted instance has the checkout's branches.
      fetchBranch: (request) =>
        localBranchFetch(world.source).fetchBranch(request),
    },
  });
  if (options.credential !== false)
    world.f.service.domain().execute({
      type: "code-host-credential.configure",
      actor: "operator",
      key: randomUUID(),
      codeHost: "gitlab",
      host,
      credentialRef: `env:${credentialVariable}`,
    });
  // GitLab reports one head pipeline, named `pipeline`, for the merge request.
  const delivery = world.f.service.delivery();
  world.f.service.domain().execute({
    type: "delivery.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: world.f.projectId,
    expectedVersion: delivery.configuration(world.f.projectId).version,
    credentialRef: null,
    grants: delivery.configuration(world.f.projectId).grants,
  });
  return { ...world, remote };
}
