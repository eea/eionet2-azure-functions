const logging = require('../lib/logging'),
  { apiGet, apiDelete } = require('../lib/provider'),
  { apiConfig, apiConfigWithSite } = require('../lib/graphClient'),
  jobName = 'GhostUserCleanup',
  removeAction = 'Remove ghost user',
  //More ghost accounts than this in one week is not realistic: it points to a wrong or
  //incomplete answer from Graph, so the run removes nobody rather than the first N.
  MAX_GHOST_USERS_PER_RUN = 20,
  GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  ENTRA_STATUS = Object.freeze({
    EXISTS: 'Exists',
    SOFT_DELETED: 'SoftDeleted',
    DELETED: 'Deleted',
    UNKNOWN: 'Unknown',
  });

async function processGhostUserCleanup(config, context) {
  try {
    const applyRemove = config.GhostUserRemovalApply?.toLowerCase() == 'true';

    const users = await loadAll(
      encodeURI(`${apiConfigWithSite.uri}lists/${config.UserListId}/items?$expand=fields&$top=999`),
    );
    const entraUsers = await loadAll(`${apiConfig.uri}users?$select=id&$top=999`),
      entraIds = new Set(entraUsers.map((u) => u.id.toLowerCase()));

    let invalid = 0;
    const candidates = [];
    for (const user of users) {
      const adUserId = user.fields?.ADUserId;
      if (!adUserId || !GUID_PATTERN.test(adUserId)) {
        invalid++;
      } else if (!entraIds.has(adUserId.toLowerCase())) {
        candidates.push(user);
      }
    }

    if (candidates.length > MAX_GHOST_USERS_PER_RUN) {
      const error = new Error(
        `${candidates.length} ghost user candidates found, above the safety limit of ${MAX_GHOST_USERS_PER_RUN}; no user was removed.`,
      );
      error.candidates = candidates.map((u) => ({
        id: u.id,
        email: u.fields.Email,
        adUserId: u.fields.ADUserId,
      }));
      throw error;
    }

    const statuses = new Map();
    let removed = 0,
      wouldRemove = 0,
      pending = 0,
      stillInEntra = 0,
      unconfirmed = 0,
      failed = 0,
      firstError;
    for (const user of candidates) {
      const fields = user.fields,
        adUserId = fields.ADUserId.toLowerCase(),
        label = `${fields.Title} (${fields.Email})`;
      if (!statuses.has(adUserId)) {
        statuses.set(adUserId, await getEntraStatus(adUserId));
      }
      const { status, error } = statuses.get(adUserId);

      if (status === ENTRA_STATUS.DELETED) {
        if (applyRemove) {
          const response = await apiDelete(
            `${apiConfigWithSite.uri}lists/${config.UserListId}/items/${user.id}`,
          );
          if (response.success) {
            removed++;
            await logging.info(
              config,
              `User ${label} removed as no longer in Entra ID`,
              undefined,
              fields,
              jobName,
              removeAction,
              fields.Email,
            );
          } else {
            failed++;
            firstError = firstError ?? response.error;
          }
        } else {
          wouldRemove++;
          await logging.info(
            config,
            `User ${label} would be removed as no longer in Entra ID (dry run)`,
            undefined,
            fields,
            jobName,
            removeAction,
            fields.Email,
          );
        }
      } else if (status === ENTRA_STATUS.SOFT_DELETED) {
        pending++;
      } else if (status === ENTRA_STATUS.EXISTS) {
        stillInEntra++;
      } else {
        unconfirmed++;
        firstError = firstError ?? error;
      }
    }

    const summary = {
      checked: users.length,
      invalid,
      candidates: candidates.length,
      removed,
      wouldRemove,
      pending,
      stillInEntra,
      unconfirmed,
      failed,
    };
    context.log(
      `Ghost user cleanup${applyRemove ? '' : ' (dry run)'}: checked ${users.length} users, ${invalid} without a valid ADUserId, ${candidates.length} not found in Entra ID, ${removed} removed, ${wouldRemove} would be removed, ${pending} still in the Entra ID recycle bin, ${stillInEntra} found on the second check, ${unconfirmed} could not be confirmed, ${failed} failed.`,
    );

    if (unconfirmed || failed) {
      await logging.warning(
        config,
        `cleanup incomplete: ${unconfirmed} candidates could not be confirmed in Entra ID, ${failed} removals failed`,
        undefined,
        { ...summary, firstError: firstError?.message },
        jobName,
      );
    } else if (candidates.length) {
      await logging.info(
        config,
        `cleanup${applyRemove ? '' : ' (dry run)'}: ${candidates.length} users not found in Entra ID, ${removed} removed, ${wouldRemove} would be removed, ${pending} still in the Entra ID recycle bin`,
        undefined,
        summary,
        jobName,
      );
    }

    return summary;
  } catch (error) {
    await logging.error(config, error, jobName, undefined, undefined, logging.PRIORITY.HIGH);
    return error;
  }
}

//Only an explicit 404 "Request_ResourceNotFound" counts as proof that the user is gone.
//Throttling, server or permission errors leave the user UNKNOWN so it is never removed.
async function getEntraStatus(adUserId) {
  const userResponse = await apiGet(`${apiConfig.uri}users/${adUserId}?$select=id`, false, true);
  if (userResponse.success) {
    return { status: ENTRA_STATUS.EXISTS };
  }
  if (!isResourceNotFound(userResponse)) {
    return { status: ENTRA_STATUS.UNKNOWN, error: userResponse.error };
  }

  //A soft-deleted user can still be restored by an admin for 30 days, so its record is
  //kept until Entra ID deletes the account permanently.
  const deletedResponse = await apiGet(
    `${apiConfig.uri}directory/deletedItems/${adUserId}?$select=id`,
    false,
    true,
  );
  if (deletedResponse.success) {
    return { status: ENTRA_STATUS.SOFT_DELETED };
  }
  if (!isResourceNotFound(deletedResponse)) {
    return { status: ENTRA_STATUS.UNKNOWN, error: deletedResponse.error };
  }
  return { status: ENTRA_STATUS.DELETED };
}

function isResourceNotFound(response) {
  const errorResponse = response.error?.response;
  return (
    errorResponse?.status === 404 && errorResponse.data?.error?.code === 'Request_ResourceNotFound'
  );
}

async function loadAll(path) {
  let result = [];
  while (path) {
    const response = await apiGet(path, true);
    //A failed page must not be swallowed: a partial listing would turn every user on the
    //missing pages into a ghost candidate.
    if (!response.success) {
      throw response.error;
    }
    result = result.concat(response.data.value);
    path = response.data['@odata.nextLink'];
  }
  return result;
}

module.exports = {
  processGhostUserCleanup: processGhostUserCleanup,
  MAX_GHOST_USERS_PER_RUN: MAX_GHOST_USERS_PER_RUN,
};
