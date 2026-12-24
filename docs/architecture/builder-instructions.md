# Architect instructions for planners and builders

- [when: tests/**,docs/**] Do not write a permanent test that pins the wording of an owner's document; test only what every future version must satisfy, such as format and size limits, and check a one-off edit from the diff. (why: Owners keep editing their documents, so a test that freezes the wording fails on their next accepted change.)
