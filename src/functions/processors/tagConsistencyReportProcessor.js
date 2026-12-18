const { apiGet } = require('../lib/provider'),
  { apiConfig, apiConfigWithSite } = require('../lib/graphClient'),
  mappingHelper = require('../lib/helpers/mappingHelper'),
  countryMappingHelper = require('../lib/helpers/countryMappingHelper'),
  { getTagType, shouldHaveTag, loadAll, NFP_TAG } = require('./tagCleanupProcessor'),
  //Teams caps a tag at 200 members and these tags are full, so a missing one cannot be added
  //and is not reported. Members who should no longer have them are still reported.
  FULL_TAGS = ['TG-Air', 'TG-Water', 'EG-CCmitigation-energy', 'EG-CCadaptation'];

//Reports in the console, for each signed-in user from the user list, the managed tags that
//are missing and the ones the user should no longer have. Changes nothing, not even the
//Logging list.
async function processTagConsistencyReport(config, context) {
  try {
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

    const teamNames = new Map(),
      actualTags = new Map(),
      extraTags = new Map(),
      skippedTags = new Set();
    for (const teamId of teamIds) {
      teamNames.set(teamId, await getTeamName(teamId));

      const tags = await loadAll(`${apiConfig.uri}teams/${teamId}/tags`);
      for (const tag of tags) {
        const tagType = getTagType(config, mappings, countryNames, teamId, tag.displayName);
        if (!tagType) {
          continue;
        }

        //A tag that still holds a user deleted from the tenant fails to list (404 NotFound),
        //so the tag is skipped and left out of the report instead of stopping it.
        let members;
        try {
          members = await loadAll(`${apiConfig.uri}teams/${teamId}/tags/${tag.id}/members`);
        } catch (error) {
          skippedTags.add(tagKey(teamId, tag.displayName));
          context.log(
            `Could not read the members of tag ${tag.displayName} (${teamNames.get(teamId)}): ${error.message}`,
          );
          continue;
        }

        for (const member of members) {
          const adUserId = member.userId?.toLowerCase(),
            userRecords = usersById.get(adUserId);
          if (!userRecords) {
            continue;
          }

          addToSet(actualTags, adUserId, tagKey(teamId, tag.displayName));
          if (
            !userRecords.some((fields) =>
              shouldHaveTag(mappings, fields, teamId, tag.displayName, tagType),
            )
          ) {
            addToSet(extraTags, adUserId, tagKey(teamId, tag.displayName));
          }
        }
      }
    }

    let usersWithInconsistencies = 0,
      noOfMissing = 0,
      noOfExtra = 0,
      notInEntraId = 0;
    for (const [adUserId, userRecords] of usersById) {
      const userActualTags = actualTags.get(adUserId) || new Set(),
        missing = [...getExpectedTags(config, mappings, userRecords)].filter(
          (key) => !userActualTags.has(key) && !skippedTags.has(key),
        ),
        extra = [...(extraTags.get(adUserId) || [])];

      if (missing.length || extra.length) {
        const fields = userRecords[0];
        //The membership job skips users deleted from Entra ID, so their tags can never be fixed.
        if (await isDeletedFromEntraId(fields.ADUserId)) {
          notInEntraId++;
          context.log(
            `User ${fields.Title} (${fields.Email}, ${fields.ADUserId}) is not in Entra ID, tag inconsistencies not reported`,
          );
          continue;
        }

        usersWithInconsistencies++;
        noOfMissing += missing.length;
        noOfExtra += extra.length;

        context.log(
          `Tag inconsistencies for user ${fields.Title} (${fields.Email}, ${fields.ADUserId}): missing [${formatTags(teamNames, missing)}], should not have [${formatTags(teamNames, extra)}]`,
        );
      }
    }

    const summary = {
      checked: usersById.size,
      usersWithInconsistencies,
      missing: noOfMissing,
      extra: noOfExtra,
      skippedTags: skippedTags.size,
      notInEntraId,
    };
    context.log(
      `Tag consistency report: checked ${usersById.size} signed-in users, ${usersWithInconsistencies} with inconsistencies, ${noOfMissing} missing tags, ${noOfExtra} tags that should be removed, ${skippedTags.size} tags that could not be read, ${notInEntraId} users with inconsistencies not in Entra ID.`,
    );

    return summary;
  } catch (error) {
    context.error('Tag consistency report failed:', error.message);
    return error;
  }
}

//The tags the user management app applies: for each tagged membership the mapping tag and
//the user's country tag in the mapping's team, and for NFPs the National-Focal-Points tag and
//the country tag in the main Eionet team.
function getExpectedTags(config, mappings, userRecords) {
  const expected = new Set();
  for (const fields of userRecords) {
    const countryName = countryMappingHelper.getCountryName(fields.Country);
    const tagMappings = mappings.filter(
      (m) =>
        m.Tag &&
        m.O365GroupId &&
        (fields.Membership?.includes(m.Membership) ||
          fields.OtherMemberships?.includes(m.Membership)),
    );

    for (const m of tagMappings) {
      !FULL_TAGS.includes(m.Tag) && expected.add(tagKey(m.O365GroupId, m.Tag));
      countryName && expected.add(tagKey(m.O365GroupId, countryName));
    }

    if (fields.NFP && config.MainEionetGroupId) {
      expected.add(tagKey(config.MainEionetGroupId, NFP_TAG));
      countryName && expected.add(tagKey(config.MainEionetGroupId, countryName));
    }
  }
  return expected;
}

//Only an explicit 404 counts as deleted; any other error keeps the user in the report.
async function isDeletedFromEntraId(adUserId) {
  const response = await apiGet(`${apiConfig.uri}users/${adUserId}?$select=id`, false, true);
  return !response.success && response.error?.response?.status === 404;
}

async function getTeamName(teamId) {
  const response = await apiGet(`${apiConfig.uri}groups/${teamId}?$select=displayName`);
  return response.success ? response.data.displayName : teamId;
}

function tagKey(teamId, tagName) {
  return `${teamId}|${tagName}`;
}

function formatTags(teamNames, keys) {
  return keys
    .map((key) => {
      const [teamId, tagName] = key.split('|');
      return `${tagName} (${teamNames.get(teamId)})`;
    })
    .join(', ');
}

function addToSet(map, key, value) {
  !map.has(key) && map.set(key, new Set());
  map.get(key).add(value);
}

module.exports = {
  processTagConsistencyReport: processTagConsistencyReport,
};
