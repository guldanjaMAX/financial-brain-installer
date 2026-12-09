import { reviewedDriveScope } from '../worker/src/lib/drive-history-protocol.js';
import { driveAccountIdOK } from '../worker/src/lib/drive-account-identity.js';

/** This attests selection policy, never completed history or a healthy feed. */
export function localDriveScopeReceipt({ policy, policyFingerprint, state, accountId = state?.drive_account_id }) {
  if (!state || !/^[a-f0-9]{64}$/.test(policyFingerprint ?? '') ||
      state.drive_policy_fingerprint !== policyFingerprint || !driveAccountIdOK(accountId) ||
      state.drive_account_id !== accountId || !Number.isSafeInteger(state.drive_grant_generation) ||
      state.drive_grant_generation < 1) return null;
  let scope;
  try {
    scope = reviewedDriveScope({root_folder_ids:policy.rootFolderIds,exclude_file_ids:policy.excludeFileIds,
      include_my_drive_root_files:policy.includeMyDriveRootFiles,exclude_paths:policy.excludePaths,
      exclude_name_parts:policy.excludeNameParts,private_path_prefixes:policy.privatePrefixes});
  } catch { return null; } // Local-only policies retain their existing ingest path.
  return {scope,account_id:accountId,grant_generation:state.drive_grant_generation,policy_fingerprint:policyFingerprint};
}
