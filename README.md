# eionet2-azure-functions

[![GitHub release](https://img.shields.io/github/v/release/eea/eionet2-azure-functions)](https://github.com/eea/eionet2-azure-functions/releases)



## Getting started

The application is build as a JavaScript application that contains Time trigger (running using a schedule defined by a cron expression) and Http trigger azure functions.

The output information is used for various reports, such as Eionet dashboard and statistics.

## Configuration.

In order to simplify the configuration the processors are grouped under several jobs in the structure detailed below.

The application uses a number of keys. All keys are stored in azure under Environment variables. The first set of keys are related to Microsoft Graph and Sharepoint connection.

    # After registering the app in Azure (App registrations) fill the fields below with appropiate values
    TENANT_ID= 
    CLIENT_ID=
    # Generate Client Secret. This is the "value" of the secret
    CLIENT_SECRET=
    # Endpoints
    AAD_ENDPOINT=https://login.microsoftonline.com
    GRAPH_ENDPOINT=https://graph.microsoft.com
    SHAREPOINT_SITE_ID= # Site ID of the -EXT-EionetConfiguration Site - with the lists
    SECONDARY_SHAREPOINT_SITE_ID=  # Site ID of the site with the Individual consultation lists -EXT-Eionet
    CONFIGURATION_LIST_ID= # The configuration list ID, stored in the -EXT-EionetConfiguration Site
    REACT_APP_REPORTNET3_KEY - contains auth key for accessing Reportnet API

The second set of keys are related to specific functions. 

The keys disable a functions if set to true. If set to false or missing the function is enabled. A key must be present only once. Removing the key has the same effect as setting it to true. The keys can be found in the Functions sections below. The keys that enable/disable a fucntion have the structure required by Azure functions engine.

    AzureWebJobs.{Name of functions}.Disabled

Also each time trigger function has a key specifying the cron expression for the running schedule.

## Time trigger functions

### AttendanceConsultations

    Config key: AzureWebJobs.AttendanceConsultations.Disabled
    Schedule key: ATTENDANCE_CONS_SCHEDULE

This function runs two processors described bellow:

#### Consultation respondants
Updates *Respondants* field on the consultation list. Each consultation has a reference to a list in the SECONDARY_SHAREPOINT_SITE_ID. From that list the countries are taken and updated in the Respondants field.

    Filters: ConsultationListId not null and StartDate <= Current time and (Closed >= Current time or Deadline >= Current time)

The consultation keeps being checked after the Closed date, until its Deadline, so that entries added to the list after closing (e.g. by an EEA colleague) are still reflected in Respondants. Consultations without a Deadline stop being checked after the Closed date. Respondants is only updated when the set of countries has changed, to preserve the item version history.

#### Meeting attendance
Processes meetings from the "Events list" and extracts the participants from the Graph API attendance records. Saves the participants in the *Event participants list*.
It either goes through those events which have **not** been processed before, as well as those which have already been processed and where the meeting end date is less than 12 hours ago. 
THis is to capture a) Older meetings, which have not been captured by the script, e.g. because it did not run regularly b) To capture participants in e.g. multi-day meetings where the initial attendance whcih was covered is not the final one 

    Filters: (Processed = 0 AND MeetingStart <= Current time) OR (Processed = 1 AND MeetingEnd >= (Current time - 12 hours))

**Microsoft Graph 60-day limit:** Microsoft only exposes online meeting data — including the join-code → meeting-id lookup this job relies on — for **60 days** after a meeting. For older meetings the lookup finds no meeting (Graph answers `404 NotFound`, "3004: Specified meeting is not found"), so their attendance can no longer be retrieved through Graph. When that happens the job logs an informational entry ("no longer available") instead of raising a "wrong organiser" alert, so organisers are not emailed about data that has simply expired. A genuinely misconfigured organiser (recent meeting, no match) and a failed Graph request are still reported distinctly. To keep the internal meeting id usable beyond the 60-day window, the job stores it on the event record (*GraphMeetingId*) the first time it is resolved.

### MeetingFields    

    Config key: AzureWebJobs.MeetingFields.Disabled
    Schedule key: MEETINGFIELDS_SCHEDULE

This job updates several fields in the "Events list". It runs on all future meetings as well as those in the past 14 weeks. 
This is to generate the "MeetingLink" from the ID for future meetings, and update the figures of participants, registrants and countries based on the "Participants list"
Updates fields in the Events list *MeetingLink, NoOfParticipants, NoOfRegistered, Countries* based on MeetingJoinId and information from participants list.
This job can run very freqently

**Meeting not found in Microsoft Graph:** the *onlineMeetings* lookup can return `404 NotFound` ("3004: Specified meeting is not found") even for a valid, future meeting with the correct organiser and Meeting ID. This affects meetings created in Outlook/Teams well in advance: Graph does not keep their online meeting record available indefinitely, and it becomes available again once the organiser opens the meeting. When that happens the job:
* keeps the existing *MeetingLink*, if one was already generated, and logs an informational entry instead of an error;
* otherwise reads the join link from the organiser's calendar event, matched by the Meeting ID in the Teams invitation body (requires the *Calendars.Read* application permission);
* logs the "check the meeting organiser and meeting code" error only when the meeting is not found in the calendar either.

    Filters: MeetingStart <= (Current time - 14 weeks)
    
### UserSingInNames

    Config key: AzureWebJobs.UserSignInNames.Disabled
    Schedule key: USERSIGNINNAMES_SCHEDULE

This function run two processors described bellow:

#### User names
Updates user display names in EEA Azure AD to include Country and NFP role if present. After update the user display name will have the following format: *John Doe (DE)* or *Jane Doe (NFP-FR)*

    Filters: SignedIn = 1 and SignedDate >= (Current time - 30 days)

#### Signed in users 
Updates the *SignedIn* field to true for users that have finalized sigining in. The information is taken from isMfaRegistered field in Graph API credentialUserRegistrationDetails report.
**For the moment requires the beta endpoint of the Graph API**

    Filters: SignedIn = 0 and SignedIn = null

### OrganisationFields

    Config key: AzureWebJobs.OrganisationFields.Disabled
    Schedule key: ORGANISATIONFIELDS_SCHEDULE

This job updates the fiels *Members* in the "Organisation list". It checks the "User list" and counts how many user are added for each organisation.
This job can run very freqently

    Filters: none

### Reportnet3Flows

    Config key: AzureWebJobs.Reportnet3Flows.Disabled
    Schedule key: REPORTNET3_SCHEDULE

Loads and saves in Sharepoint the reportnet 3 flows from Reportnet API. The API is configured in the configuration list. The new flows are inserted, the existing one are updated and the flows that are no longer returned by API are
removed from the list.

Fields copied directly: dataflowId, country, dataflowName, obligationName, obligationUrl, deadlineDate
Computed fields:
* dataflowUrl - public data flow url configured in configuration list (Reportnet2DataflowPublicUrl) + id of the dataflow,
* legalInstrumentName - sourceAlias field on the legalInstrument field inside obligation,
* legalInstrumentUrl - legalInstrumentLink field on the legalInstrument field inside obligation,
* isEEACore - copied from sharepoint ObligationsList
* status - if releasable flow is true then status is OPEN and it is CLOSED,
* reporterEmails - emails from leadReporters joined by comma ',',
* firstReleaseDate - first date from releasedDates ordered chronologically.
* lastReleaseDate - latest date from releasedDates ordered chronologically if the count of release dates is larger than 1,
* deliveryStatus - latest status from reportingDatasets if exists.

    Filters: none

### GhostUserCleanup

    Config key: AzureWebJobs.GhostUserCleanup.Disabled
    Schedule key: GHOSTUSERCLEANUP_SCHEDULE (default weekly, Sunday 02:00)
    ConfigurationListEntry: GhostUserRemovalApply

Removes from the "User list" the users whose *ADUserId* no longer exists in Entra ID (users that left or were removed from the EEA tenant without going through the Eionet user management). Each removal is logged in the Logging list as "User <name> (<email>) removed as no longer in Entra ID", with the full list record in *ApiData* so it can be recreated if needed.

The job runs as a dry run unless *GhostUserRemovalApply* is set to true in the configuration list: it then only logs "would be removed" entries, so the results can be checked before the removal is enabled.

Safeguards, so that a wrong or incomplete answer from Microsoft Graph cannot erase the user base:
* the user list and the Entra ID users are loaded completely or not at all: if any page fails, the job stops and logs a High priority error;
* users without an *ADUserId*, or with an invalid one, are never removed;
* if more than 20 users are not found in Entra ID, nobody is removed and a High priority error lists the candidates;
* each candidate is checked again on its own: only an explicit "not found" answer from Graph confirms the removal, any other error (throttling, server or permission errors) keeps the user and is reported as a warning;
* users still in the Entra ID recycle bin (deleted less than 30 days ago, can still be restored) are kept until Entra ID deletes them permanently.

Requires the *User.Read.All* application permission (listing users and reading the Entra ID recycle bin).

    Filters: none

### UserMembershipUpdates

    Config key: AzureWebJobs.UserMembershipUpdates.Disabled
    Schedule key: USERMEMBERSHIPUPDATES_SCHEDULE (default daily, 04:00)
    ConfigurationListEntry: NoOfUsersToProcessMembershipJob, UpdateAllTags, TagRemovalApply

This function runs two processors described bellow:

#### User membership
Checks the Entra ID group membership of the signed-in users from the "User list" against the groups mapped to their *Membership* and *OtherMemberships* (plus the NFP and main Eionet groups for NFPs). Missing groups are added and the related tags are applied. Groups are only added, never removed. Each corrected user is logged in the Logging list. The job stops after *NoOfUsersToProcessMembershipJob* users with inconsistencies have been corrected (1 if the key is missing).

    Filters: SignedIn = 1

#### Tag cleanup
Removes the tags that signed-in users from the "User list" should no longer have, in the teams of the mappings that have a tag and in the main Eionet team. Only the tags managed by the user management app are checked:
* mapping tags: removed when the user no longer has the membership (in *Membership* or *OtherMemberships*);
* *National-Focal-Points*: removed when the user is no longer an NFP;
* country tags: the tag of the user's own country is always kept (also when the user no longer has any tagged membership, as in the user management app); the tags of other countries are removed.

Tags created by hand (not in the mapping list and not a country name), people who are not in the "User list" and users who have not signed in yet are never touched. Each removal is logged in the Logging list as "Tag <tag> removed from user <name> (<email>)".

The job runs as a dry run unless *TagRemovalApply* is set to true in the configuration list: it then only logs "would be removed" entries, so the results can be checked before the removal is enabled.

Safeguards:
* the users and the tags of each team are loaded completely or not at all: if any of these listings fails, nothing is removed and a High priority error is logged;
* a tag whose members cannot be read (Microsoft Graph fails the listing when the tag still holds a user deleted from the tenant) is skipped and nothing is removed from it; the run ends with a warning that lists the skipped tags;
* if more than 20 inconsistent tags are found in one run, nothing is removed and a High priority error lists the candidates.

    Filters: SignedIn = 1

   
## Http trigger (On-demand) functions, to be run manually for specific cases

### UserRemoval

    Config key : AzureWebJobs.UserRemoval.Disabled

Removes users that have not finalized the sign in process or users with no activity after a specified date. See also Configuration file.
This job is designed to be run manually because of the confirmation required. The url can be obtained from the Azure portal.

Calling the job endpoint directly lists the users that can be removed.

In order to remove the users it is necessary to add the key applyRemove with value true in the url.

If loading the user list, the organisations or the sign-in activity fails, the job stops without removing anyone, logs a High priority error and returns an error response.
    
    Filters: ((SignedIn = 0 or SignedIn = null) and CreatedDateTime < CurrentTime - configuration.RemoveNonSignedInUserNoOfDays)
        OR (LastSuccesfullSignDate < configuration.UserRemovalLastSignInDateTime)
    ConfigurationListEntry: RemoveNonSignedInUserNoOfDays
    ConfigurationListEntry: UserRemovalLastSignInDateTime

## Release

See [RELEASE.md](https://github.com/eea/eionet2-azure-functions/blob/master/RELEASE.md).

## How to contribute

For now the contributions are not open outside the internal EEA project team.

## Copyright and license

The Initial Owner of the Original Code is [European Environment Agency (EEA)](http://eea.europa.eu).
All Rights Reserved.

See [LICENSE.md](https://github.com/eea/eionet2-azure-functions/blob/master/LICENSE.md) for details.
