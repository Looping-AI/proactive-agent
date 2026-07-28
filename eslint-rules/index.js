import { noDeprecatedObjectProperties } from "./no-deprecated-object-properties.js";

/** Local ESLint plugin — rules that live in this repo rather than on npm. */
export default {
  meta: { name: "local", version: "1.0.0" },
  rules: {
    "no-deprecated-object-properties": noDeprecatedObjectProperties
  }
};
