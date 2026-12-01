import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  filterReadOnlyRequests,
  resolveFoldersToRun,
  type PostmanItem,
} from "./postman-run";

describe("postman-run folder and read-only filtering", () => {
  const sampleItems: PostmanItem[] = [
    {
      name: "00 Health",
      item: [{ name: "Gateway health", request: { method: "GET" } }],
    },
    {
      name: "02 Rooms",
      item: [
        { name: "List rooms", request: { method: "GET" } },
        { name: "Create room (admin)", request: { method: "POST" } },
        { name: "Get image upload URL (admin)", request: { method: "POST" } },
      ],
    },
  ];

  it("keeps only GET/HEAD requests in read-only mode", () => {
    const filtered = filterReadOnlyRequests(sampleItems);
    assert.deepEqual(
      filtered.map((folder) => ({
        name: folder.name,
        items: folder.item?.map((entry) => entry.name) ?? [],
      })),
      [
        { name: "00 Health", items: ["Gateway health"] },
        { name: "02 Rooms", items: ["List rooms"] },
      ],
    );
  });

  it("defaults to 00-07 folders in full mode and explicit read-only folders when requested", () => {
    assert.deepEqual(resolveFoldersToRun(sampleItems, { readOnly: false }), [
      "00 Health",
      "02 Rooms",
    ]);
    assert.deepEqual(
      resolveFoldersToRun(sampleItems, {
        readOnly: true,
        foldersCsv: "00 Health, 02 Rooms",
      }),
      ["00 Health", "02 Rooms"],
    );
    assert.deepEqual(resolveFoldersToRun(sampleItems, { readOnly: true }), ["00 Health"]);
  });
});
