import "@testing-library/jest-dom";
import { beforeEach, expect } from "vitest";
import { resetForTests } from "../store/collection";
import { resetScryfallClient } from "../utils/scryfallClient";

// The Collection store is a module singleton; each test loads it fresh from its own storage.
beforeEach(() => resetForTests());

// The Scryfall client paces and caches across callers; each test starts with an idle client.
beforeEach(() => resetScryfallClient());

// A test with no assertion passes silently (#191); fail it instead.
beforeEach(() => expect.hasAssertions());
