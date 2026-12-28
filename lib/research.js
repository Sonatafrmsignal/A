const { identifyFromPhotos } = require("./identify");
const { lookupActiveAskingPrices } = require("./ebay");
const { createDraft, publicDraft } = require("./store");

function draftTitle(identification) {
  const label = String(identification.label || "Unnamed item").trim() || "Unnamed item";
  return label.slice(0, 80);
}

function draftDescription(identification) {
  const text = String(identification.description || identification.label || "").trim();
  return text || "Draft created from throwaway research photos. Replace with real listing photos before publishing.";
}

async function researchAndDraft({ photos, hint, owner }) {
  const draftOwner = String(owner || "").trim();
  if (!draftOwner) {
    const err = new Error("Draft owner is required.");
    err.status = 400;
    throw err;
  }
  const identification = await identifyFromPhotos(photos, hint);
  let query = identification.searchQuery || identification.label;
  if (query === "Unnamed item") query = "";

  const research = await lookupActiveAskingPrices({
    query,
    photo: photos[0] || null,
  });

  if (
    (identification.source === "local" || identification.label === "Unnamed item") &&
    research.comparables[0]?.title
  ) {
    identification.label = research.comparables[0].title.slice(0, 80);
    identification.searchQuery = identification.label;
    identification.description = `Similar active listings suggest: ${identification.label}.`;
    identification.source = "ebay-image-search";
  }

  const draft = await createDraft({
    owner: draftOwner,
    title: draftTitle(identification),
    description: draftDescription(identification),
    suggestedPrice: research.suggestedPrice,
    askingPrice: research.suggestedPrice,
    identification,
    research,
    photos,
  });

  return {
    identification,
    research,
    draft: publicDraft(draft),
  };
}

module.exports = {
  researchAndDraft,
};
