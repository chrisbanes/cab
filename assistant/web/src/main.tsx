import { createRoot } from "react-dom/client";
import "./styles.css";
import "./assistant.css";
import { App } from "./app.js";

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
