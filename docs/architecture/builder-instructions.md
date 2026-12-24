# Architect instructions for planners and builders

- [when: tests/**,docs/**] Do not write a permanent test that pins the wording of an owner's document; test only what every future version must satisfy, such as format and size limits, and check a one-off edit from the diff. (why: Owners keep editing their documents, so a test that freezes the wording fails on their next accepted change.)
- [when: lib/**] When a plan adds a stored value or a new decision action type, include the data schema version bump in both required files, the cleanup on project deletion and the data-model.md update, or state why none is needed. (why: Plans that add stored state can omit the version bump, leaving older code to run against data it does not understand.)
