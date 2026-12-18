const logging = require('../lib/logging'),
  { apiGet, apiPatch } = require('../lib/provider'),
  { apiConfigWithSite, apiConfigWithSecondarySite } = require('../lib/graphClient'),
  date = require('date-and-time'),
  jobName = 'ConsultationRespondants';

//Entry-point function for processing consultation respondants
let noOfUpdateRecords = 0;
async function processConsultations(configuration) {
  noOfUpdateRecords = 0;
  try {
    const consultations = await loadConsulations(configuration.ConsultationListId);
    console.log('Number of consultations for respondants loaded: ' + consultations.length);
    for (const consultation of consultations) {
      await processConsultation(consultation, configuration);
    }

    console.log('Updated ' + noOfUpdateRecords + ' running consultations');
  } catch (error) {
    await logging.error(configuration, error, jobName, undefined, undefined, logging.PRIORITY.HIGH);
    return error;
  }
}

async function loadConsulations(listId) {
  const filterDate = date.format(new Date(), 'YYYY-MM-DD');

  let path = encodeURI(
    apiConfigWithSite.uri +
      'lists/' +
      listId +
      "/items?$expand=fields&$top=999&$filter=fields/ConsultationListId ne null and fields/Startdate le '" +
      filterDate +
      "' and (fields/Closed ge '" +
      filterDate +
      "' or fields/Deadline ge '" +
      filterDate +
      "')",
  );
  let result = [];

  while (path) {
    let response = await apiGet(path, true);
    if (response.success) {
      result = result.concat(response.data.value);
      path = response.data['@odata.nextLink'];
    } else {
      path = undefined;
    }
  }

  return result;
}

async function processConsultation(consultation, configuration) {
  const consultationFields = consultation.fields;
  const countries = await getCountries(configuration, consultationFields);

  if (countries.length) {
    if (hasRespondantsChanged(consultationFields.Respondants, countries)) {
      await patchConsultation(consultation.id, consultationFields, countries, configuration);
    } else {
      console.log(`No changes to consultation ${consultationFields.Title}. Skip patch`);
    }
  }
}

function hasRespondantsChanged(existingRespondants, countries) {
  const existing = [...new Set(existingRespondants || [])].sort(),
    updated = [...countries].sort();

  return JSON.stringify(existing) !== JSON.stringify(updated);
}

async function getCountries(configuration, consultation) {
  let allowedCountries = [];
  allowedCountries = await getAllowedCountries(configuration);

  let result = [];

  if (consultation.ConsultationListId) {
    let path =
      apiConfigWithSecondarySite.uri +
      'lists/' +
      consultation.ConsultationListId +
      '/items?$expand=fields&$top=999';

    let listResult = [];

    while (path) {
      const response = await apiGet(path, true);
      if (response.success) {
        listResult = listResult.concat(response.data?.value || []);
        path = response.data['@odata.nextLink'];
      } else {
        path = undefined;
      }
    }
    if (listResult.length) {
      const firstRecord = listResult[0];
      if (!Object.prototype.hasOwnProperty.call(firstRecord.fields, 'Country')) {
        await logging.info(
          configuration,
          consultation.Title +
            ': Cannot find column "Country" in specified list ' +
            consultation.ConsultationListId,
          '',
          {},
          jobName,
        );
      } else {
        const countryList = listResult
          .map((record) => record.fields.Country)
          .filter((c) => allowedCountries.includes(c));
        result = [...new Set(countryList)];
      }
    }
  } else {
    await logging.info(
      configuration,
      consultation.Title +
        ': List with the specified ID does not exist ' +
        consultation.ConsultationListId,
      '',
      {},
      jobName,
    );
  }

  return result;
}

async function getAllowedCountries(configuration) {
  const response = await apiGet(
    apiConfigWithSite.uri + '/lists/' + configuration.ConsultationListId + '/columns',
  );
  const columns = response.data.value;

  const countryColumn = columns.find((column) => column.name === 'Respondants');
  if (countryColumn?.choice) {
    return countryColumn.choice.choices;
  }

  return [];
}

//Update respondants field on consultation
async function patchConsultation(consultationId, consultationFields, countries, configuration) {
  try {
    const path =
        apiConfigWithSite.uri +
        'lists/' +
        configuration.ConsultationListId +
        '/items/' +
        consultationId,
      response = await apiPatch(path, {
        fields: {
          'Respondants@odata.type': 'Collection(Edm.String)',
          Respondants: countries,
          //...(consultationFields.ConsultationListId && { ConsultationListId: consultationFields.ConsultationListId }),
        },
      });
    if (response.success) {
      console.log(
        'Consultation updated succesfully : ' +
          consultationFields.Title +
          ' ' +
          countries.join(','),
      );
      noOfUpdateRecords++;
      return response.data;
    }

    return undefined;
  } catch (error) {
    await logging.error(configuration, error, jobName);
    return undefined;
  }
}

module.exports = {
  processConsultations: processConsultations,
};
