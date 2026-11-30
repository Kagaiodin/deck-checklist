# Fetchlist

A checklist for gathering the cards a deck needs: import a deck list, track what you own, order or trade for, and mark it built.

## Language

**Collection**:
The cards the user already owns, keyed by lowercase card name, each with its Printings. It exists so decks can auto-tag owned cards; it is not a value tracker. There is one Collection, held by the Collection store (`src/store/collection.ts`).
_Avoid_: Inventory, library

**Printing**:
One set + collector number + foil combination of a card in the Collection, with a quantity. Two entries are the same Printing when set, collector number and foil match. Set codes match regardless of case (`MH2` and `mh2` are one set). Etched counts as foil: the Collection doesn't tell the two finishes apart. A card in a trade is the same Printing as a Collection entry when its set, collector number and foil-ness match.
_Avoid_: Version, copy

**Trade line**:
One row of a trade: a card, its finish, condition and price. Two Trade lines with the same Printing stay separate when their condition or price differ, so a Trade line is not a Printing.

**Binder**:
The user's spare cards: copies owned beyond what their decks need, minus cards they chose to keep. It's what they'd trade away.
_Avoid_: Trade binder, tradeables

**Share link**:
A link that carries a read-only snapshot of a trade, Binder or checklist inside the link itself. Opening it never changes the viewer's own data.
_Avoid_: Public link

**Collection meta**:
Where the Collection came from (file name, import time) and its card-name count. Absent until the first import or first card added.

**User data**:
What the user made and would be upset to lose: their decks, Collection, orders, trade log, deck errors and the trade in progress. Demo mode sets it aside and puts it back afterwards, and the app asks before replacing it.
_Avoid_: Profile, state

**Working state**:
What the app remembers about how the user works, rather than what they made: Collection meta, vendor history, the last vendor used, binder exclusions, and which hints were dismissed. Demo mode sets it aside like User data, so real and sample sessions don't mix, but losing it costs convenience, not the user's work.
_Avoid_: Settings, cache

**Preference**:
How the user likes the app to look: the theme (dark or light mode and an accent color), a collapsed sidebar, an open panel. It isn't tied to any data, so demo mode leaves it alone.
_Avoid_: Setting

**Backup**:
A single-file copy of the user's User data and the Working state worth keeping, made by exporting or by saving to Drive. *Importing* a Backup either merges it into this device's data or replaces it; *loading* from Drive always replaces. The trade in progress is never part of a Backup.
_Avoid_: Profile export

**Decklist**:
The lines a user pastes, uploads or fetches from Archidekt to make a deck: one card per line with a count.
_Avoid_: List, import text

**Deck import**:
Turning a Decklist into a new deck: each card is looked up on Scryfall and tagged from the Collection. Not to be confused with importing a Backup.

**Extra info**:
What a deck's cards bring along beyond the cards themselves: the tokens they make, and printings that carry a different name (a flavor name). Looked up on Scryfall once, after a Deck import, and shown in the deck's Extra Info section.
_Avoid_: Deck extras, enrichment (in UI text)

**Deck error**:
A Decklist line Scryfall couldn't match. It stays queued on its deck until the user remaps it to a real card or dismisses it.

**Built**:
A deck the user has finished assembling. Every card counts as acquired, and as owned unless it is a proxy the user tagged or a borrowed card. Unmarking a Built deck clears its checkboxes and re-tags it from the Collection.

**Order**:
Cards bought from a vendor, tracked until they arrive. An Order is Active until the user receives or cancels it; Received and Cancelled are final. The Transactions tab labels Orders "Buys".
_Avoid_: Buy, purchase

**Order line**:
One card on an Order, with a quantity and optional price. It is either linked to a card in a deck or freeform (not tied to any deck).
_Avoid_: Order card

**Receiving** an Order:
Adds each Order line's quantity to the Collection and marks every linked deck card as owned, whatever it was tagged before. Editing or deleting an Order afterwards leaves the Collection as receiving changed it.

**Cancelling** an Order:
Clears the "Ordered" tag on linked deck cards that still carry it, so the Collection can re-tag them, and tells each affected deck which cards to review. Cards the user has re-tagged since are left alone.
