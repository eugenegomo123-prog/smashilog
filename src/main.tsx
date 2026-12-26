import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { keepVersionFresh } from "./freshVersion";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);

keepVersionFresh();
// The app started, so the one-time reload in index.html may be used again another day.
sessionStorage.removeItem("smashilog_reloaded");
