import type {
  DeliveryPolicy,
  PrDeliveryObservation,
} from "../core/delivery.js";
import type { StoredRepositoryLink } from "../core/repository-links.js";
import type { PrIdentity } from "./github-delivery.js";
import type { BranchFetch, FetchBranchResult } from "./git-fetch.js";

export type CodeHost = StoredRepositoryLink["codeHost"];

/**
 * What cab asks of a code host for one project: reads of the change requests agents register,
 * and the fetch of a branch. cab takes no action on a code host; agents deliver themselves.
 */
export interface CodeHostDeliveryProvider {
  /** Fetches a branch of the repository into a cab-owned store through the isolated transport. */
  fetchBranch?(
    repositoryId: string,
    request: BranchFetch,
  ): Promise<FetchBranchResult>;
  inspectPr(identity: PrIdentity): Promise<PrDeliveryObservation>;
}
/** Builds the provider for a project's repository on `host`. */
export type CodeHostProviderFactory = (
  projectId: string,
  policy: DeliveryPolicy,
  host: string,
) => CodeHostDeliveryProvider;
export type CodeHostProviderFactories = Partial<
  Record<CodeHost, CodeHostProviderFactory>
>;
