# ProjectIQ
Make sense of every project you've built! ProjectIQ explains other people's projects for people learning to build: paste a public GitHub link (or code / README / notes) and get a summary with a visual build cycle, key files, concepts to learn, tricky interview questions, an honest review with improvements, and full notes on any topic you don't understand. Past projects and a growth map are saved in a SQLite database. No sign-in.

## Run it in VS Code
1. Install Node.js LTS (https://nodejs.org), then restart VS Code.
2. Unzip ProjectIQ.zip. In VS Code: File > Open Folder... > choose the ProjectIQ folder.
3. Terminal > New Terminal, then run: `npm install`
4. Set up the AI (below), then run: `npm start`
5. Open http://localhost:3000. Stop the server with Ctrl+C.

## Instant features (no AI, no waiting)
- **Interview prep:** opens instantly with a built-in question bank (with model answers) matched to the stack found in the project: Express, React, SQL databases, JWT auth, Docker, LLM APIs, machine learning and more. The "Add project-specific questions with AI" button then streams extra questions in one at a time, so the first one appears in seconds.
- **Improvements:** an instant checkup flags missing tests, README, CI, .env.example, lockfile, Dockerfile and license. AI review is optional on top.
- **Summary:** languages, stack, layers, how to run it and key files appear the moment you add a project.

## How it stays fast and light
- **Instant analysis (no AI):** the moment you add a project, ProjectIQ shows languages, detected stack, project layers, how to run it and key files, read straight from the code.
- **Small prompts:** the AI only receives a short digest of the project (file list, README, key excerpts), not the whole codebase, and its answers are length-capped. That uses roughly 10x fewer tokens, so free tiers last much longer.
- **Automatic fallback:** if one AI hits its usage limit or fails, the next one is used automatically (hosted keys first, then Ollama).
- **Live progress:** the button shows seconds and characters written, and results are saved so you never pay twice for the same answer.

## If the AI is still slow (local Ollama)
- The AI summary is now short (about 650 tokens) and streams in: the overview appears first, then each step, so you can read while the rest is written.
- ProjectIQ loads your Ollama model when the server starts, so the first request does not pay the model load time. Keep the Ollama app open.
- Speed depends on your computer. Smaller models are much faster: `ollama pull llama3.2:1b`, then put `OLLAMA_MODEL=llama3.2:1b` in `.env` (lower quality, roughly 2-3x faster). A free Groq or Gemini key answers in a few seconds.

## Pick your AI (set keys in `.env`)
Copy `.env.example` to `.env` (Windows: `copy .env.example .env`; Mac/Linux: `cp .env.example .env`), add one or more keys, then restart `npm start`. With several keys set, they act as backups for each other.
- **Groq (free, fastest):** key from https://console.groq.com -> `GROQ_API_KEY=`
- **Gemini (free, higher daily limits):** key from https://aistudio.google.com -> `GEMINI_API_KEY=`
- **Ollama (no key, slower):** install https://ollama.com, open the app, run `ollama pull llama3.2` once. Any installed chat model is detected automatically. Used last if no keys are set or all keys fail.
Tip: put BOTH a Groq and a Gemini key. When Groq's daily limit is used up, Gemini takes over by itself.

## Structure
- `server.js`: Express backend, GitHub reader, AI providers, SQLite (better-sqlite3)
- `public/index.html`: the whole frontend
- `data/projectiq.db`: created automatically (projects, analyses, notes, skills). Copy the file to back up.

## Notes
- Only public GitHub repositories are read. Large repos: the 22 most important files are used.
- No sign-in means anyone who can reach the server sees every project. Run it locally or on a private network.
