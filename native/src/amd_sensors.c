/* AMD GPU temperature, load and power on Windows, for Smooth mode, the temperature limit and the GPU list.
 *
 * Loads AMD's own ADL library (atiadlxx.dll, installed with the Radeon driver) at run time, so there is no SDK, no
 * extra driver and no admin right. Prints one JSON line per GPU and exits 0; with no ADL (another vendor's GPU, an old
 * driver) it prints nothing and exits 0. The app (electron/engine-pool.js readAdlSensors) reads the lines and matches
 * each to a GPU by PCI bus:device.function only. ADL has no PCI domain, so it is always printed as 0000.
 *
 *   {"pci":"0000:03:00.0","tempC":71,"utilPct":98,"powerW":142}      (a value ADL does not give is null)
 *
 * Build (MSVC, C): cl /nologo /O2 src\amd_sensors.c /Fe:build\puzzlebox-amdsensors.exe
 *
 * The structs and function types below are the few this needs, declared here instead of including the ADL SDK headers.
 * They follow ADL SDK 15.x (adl_structures.h: AdapterInfo, ADLPMLogDataOutput; adl_defines.h: the ADL_PMLOG_* sensor
 * ids). Not yet run on real hardware.
 */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ADL_OK 0
#define ADL_API_CALL __stdcall
#define ADL_PMLOG_MAX_SENSORS 256
#define ADL_PMLOG_TEMPERATURE_EDGE 8
#define ADL_PMLOG_INFO_ACTIVITY_GFX 19
#define ADL_PMLOG_ASIC_POWER 23
#define MAX_ADAPTERS 64

typedef struct AdapterInfo {
    int iSize;
    int iAdapterIndex;
    char strUDID[256];
    int iBusNumber;
    int iDeviceNumber;
    int iFunctionNumber;
    int iVendorID;
    char strAdapterName[256];
    char strDisplayName[256];
    int iPresent;
    int iExist;
    char strDriverPath[256];
    char strDriverPathExt[256];
    char strPNPString[256];
    int iOSDisplayIndex;
} AdapterInfo;

typedef struct ADLSingleSensorData { int supported; int value; } ADLSingleSensorData;
typedef struct ADLPMLogDataOutput { int size; ADLSingleSensorData sensors[ADL_PMLOG_MAX_SENSORS]; } ADLPMLogDataOutput;

typedef void *(ADL_API_CALL *MallocFn)(int);
typedef int (*CreateFn)(MallocFn, int, void **);
typedef int (*DestroyFn)(void *);
typedef int (*NumberFn)(void *, int *);
typedef int (*InfoFn)(void *, AdapterInfo *, int);
typedef int (*PMLogFn)(void *, int, ADLPMLogDataOutput *);
typedef int (*TempFn)(void *, int, int, int *);

static void *ADL_API_CALL adl_malloc(int n) { return malloc((size_t)n); }

static FARPROC sym(HMODULE m, const char *name) { return GetProcAddress(m, name); }

int main(void) {
    HMODULE dll = LoadLibraryA("atiadlxx.dll");
    if (!dll) dll = LoadLibraryA("atiadlxy.dll");
    if (!dll) return 0;
    CreateFn create = (CreateFn)sym(dll, "ADL2_Main_Control_Create");
    DestroyFn destroy = (DestroyFn)sym(dll, "ADL2_Main_Control_Destroy");
    NumberFn number = (NumberFn)sym(dll, "ADL2_Adapter_NumberOfAdapters_Get");
    InfoFn info = (InfoFn)sym(dll, "ADL2_Adapter_AdapterInfo_Get");
    PMLogFn pmlog = (PMLogFn)sym(dll, "ADL2_New_QueryPMLogData_Get");
    TempFn temp = (TempFn)sym(dll, "ADL2_OverdriveN_Temperature_Get");
    if (!create || !number || !info) return 0;

    void *ctx = NULL;
    if (create(adl_malloc, 1, &ctx) != ADL_OK || !ctx) return 0;
    int n = 0;
    if (number(ctx, &n) != ADL_OK || n <= 0 || n > 1024) { if (destroy) destroy(ctx); return 0; }
    AdapterInfo *list = (AdapterInfo *)calloc((size_t)n, sizeof(AdapterInfo));
    if (!list) { if (destroy) destroy(ctx); return 0; }
    if (info(ctx, list, n * (int)sizeof(AdapterInfo)) == ADL_OK) {
        int seen[MAX_ADAPTERS], nseen = 0;   /* bus<<16 | device<<8 | function: an adapter is listed once per display */
        for (int i = 0; i < n && nseen < MAX_ADAPTERS; i++) {
            const AdapterInfo *a = &list[i];
            if (!a->iPresent || a->iVendorID != 1002) continue;   /* AMD only */
            if (a->iBusNumber < 0 || a->iBusNumber > 255 || a->iDeviceNumber < 0 || a->iDeviceNumber > 31 ||
                a->iFunctionNumber < 0 || a->iFunctionNumber > 7) continue;
            int key = (a->iBusNumber << 16) | (a->iDeviceNumber << 8) | a->iFunctionNumber, dup = 0;
            for (int j = 0; j < nseen; j++) if (seen[j] == key) dup = 1;
            if (dup) continue;
            seen[nseen++] = key;

            int tempC = -1, util = -1, power = -1;
            ADLPMLogDataOutput *out = (ADLPMLogDataOutput *)calloc(1, sizeof(ADLPMLogDataOutput));
            if (pmlog && out && pmlog(ctx, a->iAdapterIndex, out) == ADL_OK) {
                if (out->sensors[ADL_PMLOG_TEMPERATURE_EDGE].supported) tempC = out->sensors[ADL_PMLOG_TEMPERATURE_EDGE].value;
                if (out->sensors[ADL_PMLOG_INFO_ACTIVITY_GFX].supported) util = out->sensors[ADL_PMLOG_INFO_ACTIVITY_GFX].value;
                if (out->sensors[ADL_PMLOG_ASIC_POWER].supported) power = out->sensors[ADL_PMLOG_ASIC_POWER].value;
            }
            free(out);
            if (tempC < 0 && temp) {   /* older cards: temperature only, in thousandths of a degree */
                int mc = 0;
                if (temp(ctx, a->iAdapterIndex, 1, &mc) == ADL_OK && mc > 0) tempC = mc / 1000;
            }
            if (tempC < 0 && util < 0 && power < 0) continue;
            printf("{\"pci\":\"0000:%02x:%02x.%x\"", a->iBusNumber, a->iDeviceNumber, a->iFunctionNumber);
            if (tempC >= 0) printf(",\"tempC\":%d", tempC); else printf(",\"tempC\":null");
            if (util >= 0) printf(",\"utilPct\":%d", util); else printf(",\"utilPct\":null");
            if (power >= 0) printf(",\"powerW\":%d", power); else printf(",\"powerW\":null");
            printf("}\n");
        }
    }
    free(list);
    if (destroy) destroy(ctx);
    return 0;
}
