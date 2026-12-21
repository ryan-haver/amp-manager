import { it } from "vitest";
import { ampParameterSchema, prepareAmpOperation, type AmpFolderUploadFile, type AmpParameters } from "../src/index.js";
import { openCase, openCases } from "./lab-open-upload-fixtures.js";
import { scratchCase, scratchCases, checkFolderParameters } from "./lab-scratch-fixtures.js";

it.each(openCases)("checks an active upload before publishing the final byte (%s)", async fault => {
  await openCase(fault);
});

it.each(scratchCases)("confirms both reads and confines scratch transfers to new files (%s)", async fault => {
  await scratchCase(fault);
});

it("uses the folder fields observed on the Minecraft managers and rejects incomplete file data before dispatch", () => {
  const file: AmpFolderUploadFile = { RelativePath: "data/example.txt", Base64Data: "YQ==" };
  const args: AmpParameters<"FileManagerPlugin/UploadFolder"> = { TargetDirectory: "sample", Files: [file] };
  prepareAmpOperation("FileManagerPlugin/UploadFolder", args);
  checkFolderParameters({ prepareAmpOperation, ampParameterSchema });
});
