// Self-check for the CSV column mapping in contacts/import/import-shared.ts.
// Run: node scripts/check-import-mapping.mjs
import assert from "node:assert/strict";
import {
  autoDetect,
  buildImportRows,
} from "../src/app/(app)/w/[slug]/contacts/import/import-shared.ts";

// Real Apollo CSV export header row (subset, in Apollo's order).
const headers = [
  "First Name", "Last Name", "Title", "Company Name", "Company Name for Emails",
  "Email", "Email Status", "Work Direct Phone", "Home Phone", "Mobile Phone",
  "Corporate Phone", "Other Phone", "# Employees", "Industry",
  "Person Linkedin Url", "Website", "Company Linkedin Url", "Facebook Url",
  "Twitter Url", "City", "Company Phone", "Apollo Contact Id", "Secondary Email",
];
const mapping = Object.fromEntries(headers.map((h) => [h, autoDetect(h)]));

assert.equal(mapping["Company Name"], "company");
assert.equal(mapping["Company Name for Emails"], ""); // left for the user
assert.equal(mapping["Mobile Phone"], "phone");
assert.equal(mapping["Corporate Phone"], "company_phone");
assert.equal(mapping["Person Linkedin Url"], "linkedin_url");
assert.equal(mapping["Company Linkedin Url"], ""); // company page, not the person
assert.equal(mapping["Apollo Contact Id"], "apollo_id");
assert.equal(mapping["Email Status"], "email_status");
assert.equal(mapping["Secondary Email"], "alt_email");
// ColdReach's own export headers round-trip.
assert.equal(autoDetect("linkedin_url"), "linkedin_url");
assert.equal(autoDetect("company_phone"), "company_phone");

const row = Object.fromEntries(headers.map((h) => [h, ""]));
Object.assign(row, {
  Email: "rina@pt-contoh.co.id",
  "Work Direct Phone": "",
  "Mobile Phone": "+62 812-3456-7890",
  "Other Phone": "+62 21 555 0000", // must NOT overwrite the mobile
  "Corporate Phone": "+62 21 777 1111",
  "Company Phone": "", // blank must not wipe the corporate phone
  "Person Linkedin Url": "http://www.linkedin.com/in/rina",
});
const [r] = buildImportRows([row], mapping);
assert.equal(r.phone, "+62 812-3456-7890");
assert.equal(r.company_phone, "+62 21 777 1111");
assert.equal(r.linkedin_url, "http://www.linkedin.com/in/rina");
assert.equal(r.email, "rina@pt-contoh.co.id");
assert.equal(r.rowIndex, 2);

console.log("check-import-mapping: ok");
