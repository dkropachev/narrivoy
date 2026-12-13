package com.bluegrain.narrivoy

import android.graphics.BitmapFactory
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

private val audienceOptions = listOf(
    "" to R.string.shop_all_audiences,
    "kids" to R.string.shop_audience_kids,
    "teens" to R.string.shop_audience_teens,
    "adults" to R.string.shop_audience_adults
)
private val bookTypeOptions = listOf(
    "" to R.string.shop_all_types,
    "short-story" to R.string.shop_type_short_stories,
    "novel" to R.string.shop_type_novels,
    "nonfiction" to R.string.shop_type_nonfiction
)

@Composable
internal fun BookshopEntry(onOpen: () -> Unit) {
    Surface(color = Paper, contentColor = Ink) {
        Column(
            Modifier.fillMaxWidth().windowInsetsPadding(
                WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal)
            ),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            HorizontalDivider(color = Sea.copy(alpha = 0.18f))
            Button(
                onClick = onOpen,
                modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth()
                    .padding(horizontal = 24.dp, vertical = 10.dp)
                    .heightIn(min = 48.dp).testTag("open-bookshop"),
                shape = RoundedCornerShape(12.dp)
            ) {
                Text(stringResource(R.string.shop), Modifier.weight(1f))
                Spacer(Modifier.width(12.dp))
                NavigationArrow(back = false)
            }
        }
    }
}

@Composable
private fun rememberShopCover(api: BooksApi, book: CatalogBook?, installed: InstalledBook?): ImageBitmap? {
    val cover by produceState<ImageBitmap?>(null, book?.sha256, book?.hasCover, installed?.directory) {
        value = null
        val local = installed?.let {
            withContext(Dispatchers.IO) {
                val options = BitmapFactory.Options().apply { inSampleSize = 2 }
                BitmapFactory.decodeFile(File(it.directory, it.book.cover).path, options)
            }
        }
        val remote = if (book?.hasCover == true && (local == null || installed?.book?.version != book.version)) {
            try { api.cover(book) } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
        } else null
        value = (remote ?: local)?.asImageBitmap()
    }
    return cover
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun BookshopScreen(
    state: ReaderUi,
    api: BooksApi,
    accountId: String?,
    wallet: WalletStatus?,
    freeRemaining: Int,
    ownedIds: Set<String>,
    memberIds: Set<String>,
    onBack: () -> Unit,
    onSignIn: () -> Unit,
    onRefreshAccount: () -> Unit,
    onGetCredits: () -> Unit,
    onDismissMessage: () -> Unit,
    onRead: (InstalledBook) -> Unit,
    onDownload: (CatalogBook) -> Unit,
    onClaim: (CatalogBook, Boolean) -> Unit,
    onRedeem: (CatalogBook) -> Unit
) {
    val language = state.settings.language
    val online = BuildConfig.BACKEND_URL.isNotBlank()
    val canSignIn = canAuthenticate
    var catalog by remember(language) { mutableStateOf<List<CatalogBook>?>(null) }
    var failed by remember(language) { mutableStateOf(false) }
    var loading by remember(language) { mutableStateOf(online) }
    var loadAttempt by remember(language) { mutableIntStateOf(0) }
    var selectedBook by remember(accountId, language) { mutableStateOf<CatalogBook?>(null) }
    val installed = state.installed.filter { language in it.book.editions }.associateBy { it.book.id }
    val catalogScroll = rememberLazyListState()
    val focusManager = LocalFocusManager.current
    var search by rememberSaveable(language) { mutableStateOf("") }
    var audience by rememberSaveable(language) { mutableStateOf("") }
    var bookType by rememberSaveable(language) { mutableStateOf("") }
    val hasFilters = audience.isNotEmpty() || bookType.isNotEmpty()
    val query = search.trim()
    var previewId by rememberSaveable(language) { mutableStateOf<String?>(null) }
    val previewBook = catalog?.find { it.id == previewId }
    val previewLocal = previewId?.let(installed::get)
    val previewOpen = previewId != null
    BackHandler(enabled = previewOpen) { previewId = null }
    val signedIn = accountId != null
    val canAcquire = signedIn && !state.busy && !loading

    fun retryCatalog() {
        loading = true
        failed = false
        loadAttempt++
        if (signedIn) onRefreshAccount()
    }

    fun updateSearch(value: String) {
        search = value
        catalogScroll.requestScrollToItem(0)
    }

    fun matchesCatalog(title: String, author: String, classification: BookClassification): Boolean =
        (audience.isEmpty() || audience in classification.audiences) &&
            (bookType.isEmpty() || bookType == classification.type) &&
            (title.contains(query, ignoreCase = true) || author.contains(query, ignoreCase = true))

    val clearFilters: (() -> Unit)? = if (hasFilters) {
        {
            audience = ""
            bookType = ""
            catalogScroll.requestScrollToItem(0)
        }
    } else null

    fun openPreview(id: String) {
        focusManager.clearFocus()
        previewId = id
    }

    LaunchedEffect(language, loadAttempt) {
        if (!online) return@LaunchedEffect
        failed = false
        loading = true
        try {
            catalog = api.catalog(language)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed = true
        } finally {
            loading = false
        }
    }

    val bookActions: @Composable (CatalogBook?, InstalledBook?, (() -> Unit)?) -> Unit = { book, local, openPreview ->
        val owned = book == null || book.id in ownedIds
        val included = book != null && book.id in memberIds && !owned
        ShopBookActions(
            book, local, owned, included, signedIn, canAcquire, freeRemaining, wallet, openPreview,
            onGetCredits, onRead, onDownload, onClaim, onBuy = { selectedBook = it }
        )
    }
    selectedBook?.let { book ->
        AlertDialog(
            onDismissRequest = { selectedBook = null },
            title = { Text(book.title) },
            text = { Text(pluralStringResource(R.plurals.redeem_confirm, book.creditPrice, book.creditPrice)) },
            confirmButton = {
                TextButton(
                    enabled = canAcquire && (wallet?.balance ?: 0) >= book.creditPrice,
                    onClick = { selectedBook = null; onRedeem(book) }
                ) { Text(stringResource(R.string.redeem_confirm_action)) }
            },
            dismissButton = {
                TextButton(onClick = { selectedBook = null }) { Text(stringResource(R.string.cancel)) }
            }
        )
    }

    Scaffold(
        modifier = Modifier.fillMaxSize().testTag("bookshop-screen"),
        containerColor = Paper,
        contentColor = Ink,
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        stringResource(if (previewOpen) R.string.shop_preview else R.string.shop),
                        modifier = Modifier.semantics { heading() },
                        style = MaterialTheme.typography.headlineSmall,
                        fontFamily = FontFamily.Serif
                    )
                },
                navigationIcon = {
                    val label = stringResource(if (previewOpen) R.string.shop_back_catalog else R.string.shop_back_books)
                    IconButton(onClick = { if (previewOpen) previewId = null else onBack() }, modifier = Modifier.testTag("bookshop-back")) {
                        NavigationArrow(back = true, label = label)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Paper, titleContentColor = Ink)
            )
        },
        bottomBar = {
            if (online && canSignIn && !signedIn && catalog?.isNotEmpty() == true) {
                Surface(color = Paper, contentColor = Ink) {
                    Column(
                        Modifier.fillMaxWidth().windowInsetsPadding(
                            WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal)
                        ),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        HorizontalDivider(color = Sea.copy(alpha = 0.18f))
                        Button(
                            onClick = onSignIn,
                            enabled = !state.busy,
                            modifier = Modifier.padding(horizontal = 24.dp, vertical = 10.dp).heightIn(min = 48.dp)
                        ) { Text(stringResource(R.string.sign_in)) }
                    }
                }
            }
        }
    ) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            if (state.busy || loading) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
            } else {
                HorizontalDivider(color = Sea.copy(alpha = 0.18f))
            }
            state.message?.let { ReaderMessage(it, onDismissMessage) }
            if (!previewOpen && (catalog?.isNotEmpty() == true || !online && installed.isNotEmpty())) {
                OutlinedTextField(
                    value = search,
                    onValueChange = ::updateSearch,
                    modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth()
                        .padding(start = 24.dp, top = 16.dp, end = 24.dp)
                        .testTag("bookshop-search"),
                    label = { Text(stringResource(R.string.shop_search)) },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
                    trailingIcon = {
                        if (search.isNotEmpty()) {
                            TextButton(onClick = { updateSearch("") }) {
                                Text(stringResource(R.string.shop_clear_search))
                            }
                        }
                    }
                )
                FlowRow(
                    modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth()
                        .padding(horizontal = 24.dp).padding(top = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    ShopCatalogFilter(audienceOptions, audience) {
                        audience = it
                        catalogScroll.requestScrollToItem(0)
                    }
                    ShopCatalogFilter(bookTypeOptions, bookType) {
                        bookType = it
                        catalogScroll.requestScrollToItem(0)
                    }
                }
            }
            if (previewOpen) {
                val title = previewBook?.title ?: previewLocal?.book?.editions?.get(language)?.title
                if (title != null) {
                    val cover = rememberShopCover(api, previewBook, previewLocal)
                    val excerpt = previewBook?.excerpt ?: previewLocal?.book?.editions?.get(language)?.let { BookExcerpt.opening(it) }
                    Column(
                        Modifier.widthIn(max = 640.dp).fillMaxWidth().weight(1f)
                            .verticalScroll(rememberScrollState()).padding(24.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp)
                    ) {
                        ShopCover(cover, Modifier.clip(RoundedCornerShape(12.dp)))
                        ShopTitle(title, previewBook?.author ?: previewLocal?.book?.author.orEmpty())
                        if (excerpt != null) {
                            Text(excerpt.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
                            Text(excerpt.text, style = MaterialTheme.typography.bodyLarge, fontFamily = FontFamily.Serif)
                        } else {
                            Text(stringResource(R.string.shop_excerpt_unavailable), style = MaterialTheme.typography.bodyMedium)
                        }
                        bookActions(previewBook, previewLocal, null)
                    }
                } else if (loading) {
                    Spacer(Modifier.weight(1f))
                } else {
                    Text(stringResource(R.string.shop_excerpt_unavailable), Modifier.padding(24.dp))
                }
            } else LazyColumn(
                state = catalogScroll,
                modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth().weight(1f),
                contentPadding = PaddingValues(horizontal = 24.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.spacedBy(20.dp)
            ) {
                val books = catalog
                if (failed) item("load-error") {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text(
                            stringResource(R.string.shop_load_failed),
                            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error
                        )
                        FilledTonalButton(
                            onClick = ::retryCatalog,
                            enabled = !state.busy,
                            modifier = Modifier.heightIn(min = 48.dp)
                        ) { Text(stringResource(R.string.shop_retry)) }
                    }
                }
                when {
                    !online -> {
                        item("offline") {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(stringResource(R.string.shop_offline_title), style = MaterialTheme.typography.titleLarge)
                                Text(stringResource(R.string.shop_offline), style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                        val results = installed.values.filter {
                            matchesCatalog(it.book.editions.getValue(language).title, it.book.author, it.book.classification)
                        }
                        if ((query.isNotEmpty() || hasFilters) && results.isEmpty()) {
                            item("no-results") { ShopNoResults(clearFilters) }
                        }
                        items(results, key = { "offline-${it.book.id}" }) { book ->
                            val cover = rememberShopCover(api, null, book)
                            ShopBookCard(book.book.editions.getValue(language).title, book.book.author, cover) {
                                bookActions(null, book) { openPreview(book.book.id) }
                            }
                        }
                    }
                    books != null -> {
                        item("edition") {
                            Text(
                                stringResource(R.string.shop_edition, languageName(language)),
                                modifier = Modifier.semantics { heading() },
                                style = MaterialTheme.typography.titleMedium,
                                color = Sea
                            )
                        }
                        val results = books.filter { matchesCatalog(it.title, it.author, it.classification) }
                        if (books.isEmpty()) item("empty") {
                            Text(stringResource(R.string.shop_empty), style = MaterialTheme.typography.bodyLarge)
                        } else if (results.isEmpty()) {
                            item("no-results") { ShopNoResults(clearFilters) }
                        }
                        items(results, key = { "catalog-${it.id}" }) { book ->
                            val local = installed[book.id]
                            val cover = rememberShopCover(api, book, local)
                            ShopBookCard(book.title, book.author, cover) {
                                bookActions(book, local) { openPreview(book.id) }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ShopCatalogFilter(options: List<Pair<String, Int>>, selection: String, onSelect: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val focusManager = LocalFocusManager.current
    Box {
        FilterChip(
            selected = selection.isNotEmpty(),
            onClick = {
                focusManager.clearFocus()
                expanded = true
            },
            label = { Text(stringResource(options.first { it.first == selection }.second)) },
            trailingIcon = {
                val color = LocalContentColor.current
                Canvas(Modifier.size(16.dp)) {
                    val left = Offset(size.width * 0.25f, size.height * 0.4f)
                    val tip = Offset(size.width * 0.5f, size.height * 0.65f)
                    val right = Offset(size.width * 0.75f, left.y)
                    drawLine(color, left, tip, 1.5.dp.toPx(), cap = StrokeCap.Round)
                    drawLine(color, tip, right, 1.5.dp.toPx(), cap = StrokeCap.Round)
                }
            },
            colors = FilterChipDefaults.filterChipColors(
                selectedContainerColor = Sea.copy(alpha = 0.12f),
                selectedLabelColor = Sea,
                selectedTrailingIconColor = Sea
            )
        )
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            for ((value, label) in options) {
                DropdownMenuItem(
                    text = { Text(stringResource(label)) },
                    modifier = Modifier.semantics { selected = selection == value },
                    onClick = {
                        expanded = false
                        onSelect(value)
                    }
                )
            }
        }
    }
}

@Composable
private fun ShopNoResults(onClearFilters: (() -> Unit)?) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            stringResource(R.string.shop_no_results),
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.bodyLarge
        )
        if (onClearFilters != null) {
            OutlinedButton(onClick = onClearFilters, modifier = Modifier.heightIn(min = 48.dp)) {
                Text(stringResource(R.string.shop_clear_filters))
            }
        }
    }
}

@Composable
private fun ShopCover(cover: ImageBitmap?, modifier: Modifier = Modifier) {
    cover?.let {
        Image(
            it, contentDescription = null, modifier = modifier.fillMaxWidth().aspectRatio(1.8f),
            contentScale = ContentScale.Crop
        )
    }
}

@Composable
private fun ShopTitle(title: String, author: String) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall, fontFamily = FontFamily.Serif)
        Text(author, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
private fun ShopBookCard(title: String, author: String, cover: ImageBitmap?, actions: @Composable () -> Unit) {
    ElevatedCard(
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.elevatedCardColors(containerColor = Color(0xfffdfaf3)),
        elevation = CardDefaults.elevatedCardElevation(defaultElevation = 1.dp)
    ) {
        ShopCover(cover)
        Column(Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            ShopTitle(title, author)
            actions()
        }
    }
}

@Composable
private fun ShopBookActions(
    book: CatalogBook?,
    installed: InstalledBook?,
    owned: Boolean,
    included: Boolean,
    signedIn: Boolean,
    canAcquire: Boolean,
    freeRemaining: Int,
    wallet: WalletStatus?,
    onPreview: (() -> Unit)?,
    onGetCredits: () -> Unit,
    onRead: (InstalledBook) -> Unit,
    onDownload: (CatalogBook) -> Unit,
    onClaim: (CatalogBook, Boolean) -> Unit,
    onBuy: (CatalogBook) -> Unit
) {
    val administrator = signedIn && wallet?.isAdmin == true
    val freeClaim = signedIn && freeRemaining > 0
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (included) {
            Text(
                stringResource(R.string.included_membership),
                color = Sea, style = MaterialTheme.typography.labelLarge
            )
        }
        if (book != null && !owned && !administrator) {
            val price = if (freeClaim) stringResource(R.string.shop_free_price)
                else pluralStringResource(R.plurals.shop_credit_price, book.creditPrice, book.creditPrice)
            Text(price, style = MaterialTheme.typography.titleSmall)
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (onPreview != null) {
                OutlinedButton(onClick = onPreview, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.shop_preview))
                }
            }
            if (included || owned) {
                if (installed != null) {
                    Button(onClick = { onRead(installed) }, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text(stringResource(R.string.shop_read_book))
                    }
                } else if (book != null) {
                    Button(onClick = { onDownload(book) }, enabled = canAcquire, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text(stringResource(R.string.download))
                    }
                }
            }
            if (book != null && !owned && signedIn) {
                when {
                    administrator || freeClaim -> FilledTonalButton(
                        onClick = { onClaim(book, installed == null) }, enabled = canAcquire,
                        modifier = Modifier.heightIn(min = 48.dp)
                    ) { Text(stringResource(if(administrator)R.string.admin_add_book else R.string.choose_free)) }
                    wallet != null && wallet.balance < book.creditPrice -> TextButton(
                        onClick = onGetCredits, enabled = canAcquire, modifier = Modifier.heightIn(min = 48.dp)
                    ) { Text(stringResource(R.string.shop_get_credits)) }
                    else -> Button(
                        onClick = { onBuy(book) }, enabled = canAcquire && wallet != null,
                        modifier = Modifier.heightIn(min = 48.dp)
                    ) { Text(stringResource(R.string.redeem_confirm_action)) }
                }
            }
        }
    }
}

@Composable
private fun NavigationArrow(back: Boolean, label: String? = null) {
    val color = LocalContentColor.current
    val pointsRight = back == (LocalLayoutDirection.current == LayoutDirection.Rtl)
    Canvas(
        Modifier.size(24.dp).then(
            if (label == null) Modifier else Modifier.semantics {
                contentDescription = label
            }
        )
    ) {
        val start = if (pointsRight) 5.dp.toPx() else 19.dp.toPx()
        val end = size.width - start
        val center = size.height / 2
        val wing = if (pointsRight) end - 5.dp.toPx() else end + 5.dp.toPx()
        val tip = Offset(end, center)
        val stroke = 1.8.dp.toPx()
        drawLine(color, Offset(start, center), tip, stroke, StrokeCap.Round)
        drawLine(color, Offset(wing, center - 5.dp.toPx()), tip, stroke, StrokeCap.Round)
        drawLine(color, Offset(wing, center + 5.dp.toPx()), tip, stroke, StrokeCap.Round)
    }
}

@Composable
internal fun ReaderMessage(message: String, onDismiss: () -> Unit) {
    Surface(color = Lamp.copy(alpha = 0.45f), contentColor = Ink) {
        Row(
            Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite }
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.dismiss)) }
        }
    }
}
