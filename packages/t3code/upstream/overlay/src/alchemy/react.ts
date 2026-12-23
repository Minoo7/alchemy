/** Its own module so React is only pulled ahead of T3 when a product has a UI. */
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as jsxRuntime from "react/jsx-runtime";

export { React, ReactDOM, jsxRuntime };
