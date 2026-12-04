# Ground Control Point workflow

Ground control is part of the default-off processing platform. It is available only through an authenticated Viewer administrative session with `viewer.gcp.read` or `viewer.gcp.write`. The public-share and client-session APIs have no dataset, GCP, correspondence, or raw-image routes.

## Canonical representation

- GCP set and point IDs are Viewer-owned stable identifiers.
- Every set belongs to one dataset. Its size-limited original interchange bytes are retained in the private database for auditability. If the same file already exists in the immutable dataset manifest, its ID is associated only after both the filename and SHA-256 match; the manifest is never mutated.
- Points store longitude and latitude in decimal degrees. Generic interchange uses WGS84 (`EPSG:4326`). Supported Emlid NAD83(2011) sources retain their declared geographic frame for ODM input.
- Canonical elevations and camera altitudes are meters. Ops converts them for imperial-default or metric display without rewriting stored values.
- A correspondence belongs to one processing task and links one GCP point to one image in that task's dataset using non-negative pixel X/Y coordinates.
- Database triggers reject task, GCP, or image combinations from different datasets.
- Dataset CSV/GCP source files are finalized with the private `gcp_source`
  processing role. They are retained for administrative provenance but never
  uploaded to ODM. An attempt whose included control marks exist snapshots a
  deterministic private ODM `gcp_list.txt` from them, replacing any provider
  `gcp_list.txt` in the source. Without one, a provider `gcp_list.txt` in the
  source is forwarded as uploaded, unless the run skipped GCPs (see below); an
  attempt that has excluded or checkpoint-only points and a provider list is
  refused (`gcp_manual_input_conflict`). Restart/replay of that same attempt
  reuses its frozen inputs; retry creates a new Attempt and freezes a new
  snapshot from the correspondences current at retry time (a skipped run's
  retry stays skipped).

## GCPs in New task

Choose files, the server-storage browser and folders of either kind carry every CSV of up to 2 MB, at any folder depth, into the dataset as `gcp_source`. A server copy records how many it carried in the dataset's `metadata.gcpSourceCount`.

Photos picked one by one in the server-storage browser bring the CSVs of each photo's folder tree (at any depth) as well, never that folder's other photos. A saved copy made before CSVs travelled with photos keeps its survey file on the import mount: `GET /api/v1/datasets/:datasetId/gcp-folder-sources` lists the CSVs in the folder tree its copy operation recorded, and `POST /api/v1/datasets/:datasetId/gcp-sets/import-folder-source` (`{path}`, Idempotency-Key) imports one of those paths only. New task shows the found card for them, and the editor imports every valid one automatically when no survey file came with the photos.

New task shows a **Ground control points** card next to Start processing:

- A local selection or a server-storage pick that includes a CSV shows **Ground control points found** with the file names at once. A server folder's CSVs are known when its copy finishes (`metadata.gcpSourceCount`), so Start stops there and shows the same card. A saved source is read exactly: its GCP sets, then every `GET /api/v1/datasets/:id/gcp-sources` page. A CSV that could not be read, or a reply without its collections, shows the error with Try again and Skip GCPs, never "no survey".
- Start is disabled until the card is decided: **Edit GCPs** or **Skip GCPs**. Without a CSV the card offers **Add GCPs** and processing starts as before. Duplicates skip this step.
- **Edit GCPs** waits for the source to finish, makes the task (`POST /api/v1/tasks` with `gcpDecision: true`, stored as `metadata.gcpDecisionRequired`; nothing runs yet) and opens the GCP editor over New task. **Save** returns to New task with a summary (for example "7 controls, 2 checkpoints, 31 marks"), read fresh from the server. An included point without marks blocks Start and is named; fewer than 3 marks on a point is a warning only.
- **Start processing** creates the first attempt on that task (`POST /api/v1/tasks/:id/attempts`) with the New task node, preset and options and `gcpStep`, after checking the rule again on fresh reads. A changed task name is saved first. **Skip GCPs** is refused while the task has marks.

The server checks `gcpStep` in the same transaction that freezes the run's inputs:

- `start`: the dataset's sets must have an included control, and every included point in every set must have at least one mark. Control marks become `gcp_list.txt` as described below.
- `skip`: the task must have no marks. The run sends no GCP list at all: a provider `gcp_list.txt` in the source is left out of the submitted inventory and the upload, and the original file is untouched. The decision is kept in the attempt's submission provenance (`gcpSkipped`).
- A first start of a task made for the GCP step without `gcpStep` is refused (`gcp_decision_required`).

If New task is left after Edit GCPs, the task stays in the project as **not started**, with its marks. Its menu offers **Start processing** and **Start without GCPs**, which open the run form with the same checks.

## GCP editor

The editor is one full-page view, opened from New task or from a task's **Ground control points** menu entry (for changes before a Reprocess). There is no separate GCP page or `panel=gcp` route.

- **Points** lists every point of every set: name, role (Control or Check), mark count and Include. Included and excluded points are listed apart. A point whose nearest camera is more than 100 m away (or beyond that photo's recorded footprint) is flagged as outside the photo area. Survey files that came with the photos and state their units are imported when the editor opens; one that does not state its units asks for metres or US survey feet, then previews and imports with the confirmation token. Another points file (Emlid CSV, generic CSV or GeoJSON) can be imported by hand.
- **Photos** shows the photos whose camera position is within the radius of the selected point, nearest first. The radius defaults to 50 ft (15.24 m), with 5, 25, 50 and 100 ft presets (2, 8, 15, 30 m for metric users) and a custom value. When no photo is in range, the editor says how far the nearest one is and offers to widen to it.
- **Map** shows the points, the camera positions (in range, marked) and the radius circle over the Viewer's satellite imagery (the same Esri layer as New task's photo preview). Drag, wheel or pinch to move; +/− and **Fit all**; the scale bar uses the editor's units. Clicking a point selects it; clicking a camera opens its photo.
- **Photos** load as thumbnails three at a time, only while shown. A thumbnail says when it is loading, and one that fails is tried again before it shows **Not loaded**.
- Clicking a photo opens it large: scroll or the buttons zoom, drag pans, and a click places or moves the selected point's mark at that pixel. Delete removes it. **Next photo after marking** is off by default. Marks show on the thumbnails.
- Include, role and every mark are saved as they change, each request with its own `Idempotency-Key`; a retry of a failed change reuses its key. **Cancel** (or Escape) warns while a change is saving or could not be saved; **Save** waits for changes in flight and returns.
- Staff with `viewer.gcp.read` only see the same view without any write control. The editor closes if the session that opened it is replaced or loses GCP access.

Every imported point starts included, instant reads (`1`) and their 2-minute averages (`1a`) alike. Staff exclude the points they do not use.

Later runs:

- A replay of the same attempt reuses its frozen inputs.
- **Retry** of a skipped run stays skipped, and is refused (`gcp_decision_changed`) once marks were added. Use Reprocess to run with them.
- **Reprocess** creates an ordinary run without `gcpStep`: included control marks become the generated `gcp_list.txt`. Without them, a provider `gcp_list.txt` in the source is forwarded as uploaded, unless the dataset has excluded or checkpoint-only points, which is refused (`gcp_manual_input_conflict`).

## Control points and checkpoints

Every point has a role: `control` (default) or `checkpoint`. Emlid imports set `checkpoint` when the point's Code is CP, CHK, check or checkpoint; generic CSV takes an optional `role` column and GeoJSON an optional `properties.role`. Staff can change a role in the GCP editor (`PATCH /api/v1/gcp-points/:id` with `role`).

When an attempt is created:

- Included control marks become the generated `gcp_list.txt`. Checkpoint marks never reach ODM. A skipped run has no generated list.
- Checkpoint marks are frozen with their surveyed position, Elevation and ellipsoidal height in the immutable `processing_attempt_gcp_checkpoints` row for the accuracy report.
- If the attempt has a generated `gcp_list.txt`, its options get `use-exif: false` (a provider list forwarded from the source does not change options). ODM georeferences from photo GPS and ignores the GCP file when `use-exif` is on, and the Large 3D and High-Res presets set it.

## Checkpoint accuracy

`GET /api/v1/attempts/:id/gcp-checkpoints` (`viewer.gcp.read`) returns the attempt's frozen checkpoints. The task's GCP panel shows the report for its latest run. The report samples compatible checkpoints on a DSM that declares a WGS84 UTM horizontal CRS (`EPSG:32601`–`32660` north or `EPSG:32701`–`32760` south). For new snapshots it can sample checkpoints with an admissible height declaration and a declared WGS84 horizontal frame. Unsupported points, points outside the DSM and points without a valid sample do not contribute to the statistics. Checkpoints frozen before the frame was recorded are sampled as WGS84, so an older NAD83(2011) Emlid checkpoint gets no frame conversion. A DSM vertical unit tag the report cannot convert, or a DSM that is not WGS84 UTM, fails the whole report rather than single points.

For each measured checkpoint, the residual is the DSM sample (bilinear between pixel centres) minus the surveyed Elevation, in metres. The report converts supported DSM vertical unit tags for metres, international feet and US survey feet, and assumes metres when the tag is absent. Mean, RMSE and largest residual summarize the measured points. Interpret the differences only when the heights use a compatible vertical reference. The report cannot verify the DSM's vertical datum, measure horizontal error or establish absolute survey accuracy.

## gcp_list.txt and heights

```text
<horizontal_crs>
<longitude> <latitude> <elevation_m> <pixel_x> <pixel_y> <image_name> <label>
```

- The header describes the horizontal frame of the input coordinates. Viewer writes `EPSG:4326` for WGS84 and `EPSG:6318` for supported Emlid NAD83(2011) declarations. The position comes from the imported longitude and latitude, in that order. Use each output product's CRS metadata to identify its horizontal grid.
- Viewer normalizes the source Elevation to metres before writing it as Z. For Emlid, Viewer uses the supported unit declared by the source or confirmed during preview and converts US survey feet when applicable. The separate Ellipsoidal height field is not substituted for Elevation.
- The horizontal-only header requests no vertical datum or geoid conversion. The source labels document the declared reference. They do not verify the vertical datum of the DSM, point cloud or model, or establish that ODM preserved the input Z values.
- The label is the point name with whitespace replaced by `_`; ODM keeps it as the point name.

## Generic interchange v1

The API accepts at most 2 MiB and 5,000 points in either of these explicit formats:

### `generic-csv-v1`

UTF-8 RFC-style CSV with the exact header below. `description` is optional; the other columns are required. Unknown columns are rejected so a vendor export cannot be silently misinterpreted.

```csv
point_id,label,latitude,longitude,elevation_m,description
GCP-01,North target,44.500100,-88.100200,243.84,Painted nail
```

### `generic-geojson-v1`

A GeoJSON `FeatureCollection` containing only 3D `Point` features. Coordinates are `[longitude, latitude, elevation_m]`; `properties.point_id` and `properties.label` are required, and `properties.description` is optional.

## Emlid Flow CSV (`emlid-all-columns-v1`)

The Emlid Flow CSV export with all columns. Required: Name, Easting, Northing, Elevation, Latitude, Longitude, Ellipsoidal height and CS name; Code and Description are optional. All rows must share one CS name, which sets the linear unit (m or ftUS); if it doesn't, staff choose it in the preview. Elevation is stored in metres and used as the height; Ellipsoidal height is kept for checks and the accuracy report. Staff confirm the preview before the set is saved.

## Image assistance

Dataset finalization indexes JPEG dimensions, capture time, GPS longitude/latitude, and altitude when those EXIF values exist. Selecting a GCP asks Viewer for up to 200 dataset images ranked by camera-to-GCP great-circle distance. By default the editor lists photos whose camera position is within 50 ft (15.24 m) of the point; staff can change the radius (shown in feet or metres per their display units). The API also offers Auto radius and Nearest images modes. The API keeps metres (`radiusM`) and uses the same 50 ft default when no mode is given. This is only a search suggestion: geographic proximity does not prove that a point is visible in an image. An operator must inspect an image and explicitly save its pixel correspondence.

Raw image bytes flow directly from the Viewer origin to the authenticated Ops browser. They do not pass through the Operations Worker, are sent with private no-store headers, and are never public assets.

## Administrative routes

| Route | Permission | Purpose |
| --- | --- | --- |
| `GET /api/v1/datasets/:datasetId/gcp-sets` | `viewer.gcp.read` | List dataset GCP sets |
| `POST /api/v1/datasets/:datasetId/gcp-sets/import` | `viewer.gcp.write` | Parse and import a versioned generic file |
| `GET /api/v1/gcp-sets/:id` | `viewer.gcp.read` | Read canonical points |
| `DELETE /api/v1/gcp-sets/:id` | `viewer.gcp.write` | Remove a set and its marks |
| `PATCH/DELETE /api/v1/gcp-points/:id` | `viewer.gcp.write` | Correct or remove a point |
| `GET /api/v1/datasets/:datasetId/gcp-images` | `viewer.gcp.read` | Read indexed image positions/ranking |
| `GET /api/v1/datasets/:datasetId/gcp-images/:fileId/content` | `viewer.gcp.read` | Stream one private source image |
| `GET /api/v1/attempts/:id/gcp-checkpoints` | `viewer.gcp.read` | Frozen checkpoints and their vertical residuals |
| `GET/POST /api/v1/tasks/:taskId/gcp-correspondences` | `viewer.gcp.read` / `viewer.gcp.write` | List or save task marks |
| `PATCH/DELETE /api/v1/gcp-correspondences/:id` | `viewer.gcp.write` | Correct or remove a mark |

Every mutation requires `Idempotency-Key` and uses the same session-bound replay/conflict behavior as the processing control plane.
