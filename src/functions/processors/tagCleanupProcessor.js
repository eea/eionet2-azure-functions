const logging = require('../lib/logging'),
  { apiGet, apiDelete } = require('../lib/provider'),
  { apiConfig, apiConfigWithSite } = require('../lib/graphClient'),
  mappingHelper = require('../lib/helpers/mappingHelper'),
  countryMappingHelper = require('../lib/helpers/countryMappingHelper'),
  jobName = 'UserMembershipUpdates',
  removeAction = 'Remove tag',
  NFP_TAG = 'National-Focal-Points',
  //More inconsistent tags than this in one run points to a wrong mapping or an incomplete
  //answer from Graph, so the run removes nothing rather than the first N.
  MAX_TAG_REMOVALS_PER_RUN = 20;

//Removes the managed tags (mapping tags, country tags and the NFP tag) that signed-in users
//from the user list should no longer have. Tags created by hand and people who are not in
//the user list are never touched.
async function processTagCleanup(config, context) {
  try {
    const applyRemove = config.TagRemovalApply?.toLowerCase() == 'true';

    await mappingHelper.initialize(config);
    await countryMappingHelper.initialize(config);
    const mappings = mappingHelper.getMappings(),
      countryNames = new Set(countryMappingHelper.getCountryNames());

    const users = await loadAll(
        encodeURI(
          `${apiConfigWithSite.uri}lists/${config.UserListId}/items?$expand=fields&$top=999&$filter=fields/SignedIn eq 1`,
        ),
      ),
      usersById = new Map();
    for (const user of users) {
      const adUserId = user.fields?.ADUserId?.toLowerCase();
      if (adUserId) {
        usersById.set(adUserId, [...(usersById.get(adUserId) || []), user.fields]);
      }
    }

    const teamIds = [
      ...new Set(
        [
          config.MainEionetGroupId,
          ...mappings.filter((m) => m.Tag).map((m) => m.O365GroupId),
        ].filter((id) => !!id),
      ),
    ];

    const candidates = [],
      skippedTags = [];
    let firstError;
    for (const teamId of teamIds) {
      const tags = await loadAll(`${apiConfig.uri}teams/${teamId}/tags`);
      for (const tag of tags) {
        const tagType = getTagType(config, mappings, countryNames, teamId, tag.displayName);
        if (!tagType) {
          continue;
        }

        //A tag that still holds a user deleted from the tenant fails to list (404 NotFound),
        //so the tag is skipped and nothing is removed from it, instead of stopping the cleanup.
        let members;
        try {
          members = await loadAll(`${apiConfig.uri}teams/${teamId}/tags/${tag.id}/members`);
        } catch (error) {
          skippedTags.push(`${tag.displayName} (${teamId})`);
          firstError = firstError ?? error;
          continue;
        }

        for (const member of members) {
          const userRecords = usersById.get(member.userId?.toLowerCase());
          if (
            userRecords &&
            !userRecords.some((fields) =>
              shouldHaveTag(mappings, fields, teamId, tag.displayName, tagType),
            )
          ) {
            candidates.push({ teamId, tag, member, fields: userRecords[0] });
          }
        }
      }
    }

    if (candidates.length > MAX_TAG_REMOVALS_PER_RUN) {
      const error = new Error(
        `${candidates.length} inconsistent tags found, above the safety limit of ${MAX_TAG_REMOVALS_PER_RUN}; no tag was removed.`,
      );
      error.candidates = candidates.map((c) => ({
        tag: c.tag.displayName,
        email: c.fields.Email,
        adUserId: c.fields.ADUserId,
      }));
      throw error;
    }

    let removed = 0,
      wouldRemove = 0,
      failed = 0;
    for (const { teamId, tag, member, fields } of candidates) {
      const label = `${fields.Title} (${fields.Email})`;
      if (applyRemove) {
        const response = await apiDelete(
          `${apiConfig.uri}teams/${teamId}/tags/${tag.id}/members/${member.id}`,
        );
        if (response.success) {
          removed++;
          await logging.info(
            config,
            `Tag ${tag.displayName} removed from user ${label}`,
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
          `Tag ${tag.displayName} would be removed from user ${label} (dry run)`,
          undefined,
          fields,
          jobName,
          removeAction,
          fields.Email,
        );
      }
    }

    const summary = {
      checked: users.length,
      candidates: candidates.length,
      removed,
      wouldRemove,
      failed,
      skippedTags: skippedTags.length,
    };
    context.log(
      `Tag cleanup${applyRemove ? '' : ' (dry run)'}: checked ${users.length} signed-in users, ${candidates.length} inconsistent tags, ${removed} removed, ${wouldRemove} would be removed, ${failed} failed, ${skippedTags.length} tags could not be read.`,
    );

    if (failed || skippedTags.length) {
      await logging.warning(
        config,
        `tag cleanup incomplete: ${skippedTags.length} tags could not be read, ${failed} tag removals failed`,
        undefined,
        { ...summary, skippedTagNames: skippedTags, firstError: firstError?.message },
        jobName,
      );
    }

    return summary;
  } catch (error) {
    await logging.error(config, error, jobName, undefined, undefined, logging.PRIORITY.HIGH);
    return error;
  }
}

function getTagType(config, mappings, countryNames, teamId, tagName) {
  if (mappings.some((m) => m.O365GroupId === teamId && m.Tag === tagName)) {
    return 'mapping';
  }
  if (teamId === config.MainEionetGroupId && tagName === NFP_TAG) {
    return 'nfp';
  }
  if (countryNames.has(tagName)) {
    return 'country';
  }
  return undefined;
}

//The user's own country tag is always kept, as the user management app keeps it when the
//last tagged membership is removed; only tags of other countries are inconsistent.
function shouldHaveTag(mappings, fields, teamId, tagName, tagType) {
  if (tagType === 'mapping') {
    return mappings.some(
      (m) =>
        m.O365GroupId === teamId &&
        m.Tag === tagName &&
        (fields.Membership?.includes(m.Membership) ||
          fields.OtherMemberships?.includes(m.Membership)),
    );
  }
  if (tagType === 'nfp') {
    return !!fields.NFP;
  }
  return tagName === countryMappingHelper.getCountryName(fields.Country);
}

async function loadAll(path) {
  let result = [];
  while (path) {
    const response = await apiGet(path, true);
    //A partial listing would leave the cleanup half done without anyone noticing.
    if (!response.success) {
      throw response.error;
    }
    result = result.concat(response.data.value);
    path = response.data['@odata.nextLink'];
  }
  return result;
}

module.exports = {
  processTagCleanup: processTagCleanup,
  getTagType: getTagType,
  shouldHaveTag: shouldHaveTag,
  loadAll: loadAll,
  NFP_TAG: NFP_TAG,
  MAX_TAG_REMOVALS_PER_RUN: MAX_TAG_REMOVALS_PER_RUN,
};
