// Run with node --test tests/local-storage.test.cjs. No Expo or device storage.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");

const service = ts.transpileModule(
  readFileSync(join(__dirname, "../src/lib/vibecode-cloud.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }
).outputText;

function fixture() {
  const data = new Map();
  const storage = {
    async getItem(key) { return data.get(key) ?? null; },
    async setItem(key, value) { data.set(key, value); },
    async removeItem(key) { data.delete(key); },
  };
  const exports = {};
  const load = (id) => {
    if (id === "react-native") return {};
    assert.equal(id, "@react-native-async-storage/async-storage");
    return storage;
  };
  new Function("exports", "require", "console", service)(exports, load, { log() {}, error() {} });
  return { data, storage, cloud: exports.vibecodeCloud };
}

for (const [key, save] of [
  ["vibecode_saved_recipes", (c, title) => c.saveRecipe({ title })],
  ["vibecode_scan_history", (c, imageUri) => c.addScanToHistory({ imageUri })],
  ["vibecode_meal_plans", (c, date) => c.addMealPlan({ date, mealType: "lunch" })],
  ["vibecode_collections", (c, name) => c.createCollection({ name })],
]) {
  test(key + " preserves the original bytes when a read fails", async () => {
    const { data, storage, cloud } = fixture();
    const original = '[{"id":"original"}]';
    data.set(key, original);
    storage.getItem = async () => { throw Error("unavailable"); };
    await assert.rejects(save(cloud, "attempt"));
    assert.equal(data.get(key), original);
  });

  test(key + " refuses corrupt or invalid data without overwriting it", async () => {
    for (const value of ["", "{", "null", "{}", "[null]", "[{}]"]) {
      const { data, cloud } = fixture();
      data.set(key, value);
      await assert.rejects(save(cloud, "attempt"));
      assert.equal(data.get(key), value);
    }
  });

  test(key + " serializes 20 simultaneous writes and keeps the prior entry", async () => {
    const { data, cloud } = fixture();
    data.set(key, '[{"id":"original"}]');
    const records = await Promise.all(Array.from({ length: 20 }, (_, i) => save(cloud, String(i))));
    const ids = JSON.parse(data.get(key)).map(x => x.id);
    assert.deepEqual(ids.sort(), ["original", ...records.map(x => x.id)].sort());
  });

  test(key + " propagates failed writes and unblocks later operations", async () => {
    const { data, storage, cloud } = fixture();
    data.set(key, '[{"id":"original"}]');
    const write = storage.setItem;
    storage.setItem = async () => {
      storage.setItem = write;
      throw new Error("full");
    };
    const first = save(cloud, "one");
    const second = save(cloud, "two");
    await assert.rejects(first, /full/);
    const saved = await second;
    assert.deepEqual(JSON.parse(data.get(key)).map(x => x.id).sort(), ["original", saved.id].sort());
  });
}

test("two toggles cancel out while an edit and addition survive", async () => {
  const { cloud } = fixture();
  const { id } = await cloud.saveRecipe({ title: "initial", isFavorite: false });
  await Promise.all([
    cloud.toggleFavorite(id), cloud.saveRecipe({ title: "other" }),
    cloud.updateRecipe(id, { title: "updated" }), cloud.toggleFavorite(id),
  ]);
  assert.equal((await cloud.getRecipe(id)).isFavorite, false);
  assert.equal((await cloud.getRecipe(id)).title, "updated");
  assert.equal((await cloud.getRecipes()).length, 2);
});

test("clears respect order and scan history still keeps the latest 50", async () => {
  const { cloud } = fixture();
  await Promise.all([cloud.saveRecipe({ title: "old" }), cloud.clearAllData(), cloud.saveRecipe({ title: "new" })]);
  assert.deepEqual((await cloud.getRecipes()).map(x => x.title), ["new"]);
  await Promise.all([cloud.addScanToHistory({ imageUri: "old" }), cloud.clearScanHistory()]);
  assert.deepEqual(await cloud.getScanHistory(), []);
  await Promise.all(Array.from({ length: 55 }, (_, i) => cloud.addScanToHistory({ imageUri: String(i) })));
  assert.deepEqual((await cloud.getScanHistory()).map(x => x.imageUri), Array.from({ length: 50 }, (_, i) => String(54 - i)));
});

test("initialization refuses corrupt profile bytes and can recover", async () => {
  const { cloud, data } = fixture();
  data.set("vibecode_user_profile", "null");
  await assert.rejects(cloud.initialize());
  assert.equal(data.get("vibecode_user_profile"), "null");
  data.clear();
  await Promise.all([cloud.initialize(), cloud.initialize(), cloud.updateUserProfile({ name: "one" }), cloud.updateUserProfile({ cookingLevel: "expert" })]);
  const profile = await cloud.getUserProfile();
  assert.equal(profile.name, "one");
  assert.equal(profile.cookingLevel, "expert");
});

test("collection initialization and simultaneous membership changes preserve order", async () => {
  const { cloud } = fixture();
  await Promise.all([cloud.getCollections(), cloud.addRecipeToCollection("favorites", "one"),
    cloud.addRecipeToCollection("favorites", "two"), cloud.removeRecipeFromCollection("favorites", "one")]);
  assert.deepEqual((await cloud.getCollections())[0].recipeIds, ["two"]);
  assert.equal(await cloud.deleteCollection("favorites"), false);
});
