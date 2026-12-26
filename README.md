# GPS SERIAL MONITOR

![Preview with Demo Data](./preview-demo-data.png)

Plain HTML, CSS and JavaScript. No libraries, no build step, no server code.

## WIRING

GPS straight to a USB-serial (FTDI) adapter:

    GPS VCC -> adapter VCC      GPS GND -> adapter GND
    GPS TX  -> adapter RX       (GPS RX is not needed)
    Baud on the page: 9600

GPS through an ESP32 (so your other sensors show up too):

    GPS TX -> GPIO 16,  GPS VCC -> 5V (VIN),  GPS GND -> GND
    Baud on the page: 115200

    void setup() {
      Serial.begin(115200);
      Serial2.setRxBufferSize(1024);
      Serial2.begin(9600, SERIAL_8N1, 16, 17);
    }
    String gps;
    void loop() {
      while (Serial2.available()) {          // pass whole GPS lines to USB
        char c = Serial2.read();
        if (c == '\n') { Serial.println(gps); gps = ""; }
        else if (c != '\r' && gps.length() < 120) gps += c;
      }
      static uint32_t last;
      if (millis() - last > 2000) {          // anything else you print also shows
        last = millis();
        Serial.printf("Uptime: %lu s, Free memory: %u\n", last / 1000, ESP.getFreeHeap());
      }
    }

## OPEN IT ON A COMPUTER

Double-click index.html, in Chrome, Edge, Opera, or Firefox 151 or newer.
Press Connect and choose the port. Close the Arduino Serial Monitor first:
only one program can use the port at a time.

## OPEN IT ON ANDROID

Android Chrome only allows USB on an https:// page, so put this folder online once.
With GitHub Pages: make a repository, upload everything in this folder, then
Settings > Pages > Deploy from a branch > main. Open the https:// address it gives you.
Connect the board with a USB OTG adapter, press Connect and allow the device.
After the first visit the page also opens without internet.

Chips supported on Android: CP2102/CP210x, CH340/CH341, CH9102, FTDI, Arduino,
and boards with their own USB port (ESP32-S3 and similar).

## IPHONE AND IPAD

Apple does not let web pages use USB serial, in any browser. The page opens there and
can show a saved log (More > Open a saved log), but it cannot connect to the cable.

## IF SOMETHING IS WRONG

Unreadable characters ...... wrong baud rate. Try 9600, then 115200.  
Nothing arrives ............ GPS TX must go to RX. Check power and ground.  
"Searching for satellites" . put the antenna under open sky. The first fix can take several minutes, and longer indoors or not at all.  
Port list is empty ......... use a USB cable that carries data, and install the `CH340` or `CP210x` driver on Windows.

## FILES

`index.html`: the page  
`style.css`: colours and layout  
`js/serial.js`: USB and serial connection  
`js/nmea.js`: reads GPS sentences and other values  
`js/charts.js`: sky map, bars, history, path  
`js/demo.js`: demo data  
`js/app.js`: joins everything together  
`sw.js`: lets the page open without internet  
